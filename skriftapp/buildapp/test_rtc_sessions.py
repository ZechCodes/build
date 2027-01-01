"""The real issuer, an independent signed polling device and a fake TURN service."""

import base64
import re
from datetime import timedelta
from uuid import UUID, uuid4

import pytest
from sqlalchemy import update

from buildapp import ice_servers
from buildapp.bridge_http_test_support import cookie_snapshot, csrf, real_login, restore
from buildapp.clock import utc_now
from buildapp.ice_servers import ice_servers as provider_ice_servers
from buildapp.models import Device
from buildapp.skrift_app_test_support import on_database
from buildapp.test_disabled_account_access import account as account, skrift_app as skrift_app
from buildapp.test_turn_logins import ICE, LOGOUT, PASSWORD, provider as provider, rows, servers, sweep

SESSION = "/api/rtc/session"


def issue(account, *, headers=None, **params):
    query = {"device_id": str(account.device), "turn_renewal": "1", **params}
    return account.client.post(ICE, params=query, headers=headers)


def signed(account, session, *, age=0):
    stamp = int(utc_now().timestamp()) - age
    challenge = f"rtc-session.{account.device}.{session}.{stamp}"
    return {
        "device_id": str(account.device), "rtc_session_id": session, "timestamp": stamp,
        "signature_b64": base64.b64encode(account.identity.sign(challenge.encode())).decode(),
    }


def check(account, session, expected):
    response = account.client.post(SESSION, json=signed(account, session))
    assert response.status_code == 200
    assert response.json() == {"active": expected}
    assert "no-store" in response.headers["cache-control"]


def test_joint_opt_in_uses_ten_minutes_and_keeps_account_tag(account, provider, monkeypatch):
    calls = []

    def mint(key, token, ttl_seconds=86400, *, custom_identifier, require_tag=False):
        assert require_tag == (ttl_seconds == 600)
        calls.append((ttl_seconds, custom_identifier))
        return servers(f"private-{len(calls)}")

    monkeypatch.setattr(ice_servers, "ice_servers", mint)
    for legacy in ("0", "true", ""):
        assert issue(account, turn_renewal=legacy).json() == {"iceServers": servers(f"private-{len(calls)}")}
    for index in range(10):
        response = issue(account)
        assert response.status_code == 201
        assert "no-store" in response.headers["cache-control"]
        result = response.json()
        if index == 0:
            session = result["rtc_session_id"]
            assert session == str(UUID(session)) and UUID(session).version == 4
        assert result == {"rtc_session_id": session, "iceServers": servers(f"private-{len(calls)}"),
                          "turn_ttl_s": 600}
    tag = calls[0][1]
    assert re.fullmatch("[0-9a-f]{32}", tag)
    assert calls == [(86400, tag)] * 3 + [(600, tag)] * 10
    logins = rows(account)
    for row, (ttl, _) in zip(logins, calls, strict=True):
        assert row.user_id == account.user and row.device_id == account.device
        assert row.expires_at - row.issued_at == timedelta(seconds=ttl)
    check(account, session, True)


def test_unavailable_attribution_does_not_issue_untracked_short_logins(account, provider, monkeypatch):
    async def missing(*args):
        return None

    monkeypatch.setattr("buildapp.turn_tags.for_mint", missing)
    monkeypatch.setattr(ice_servers, "ice_servers", lambda *a, **k: pytest.fail("untagged short mint"))
    check(account, assert_retry(issue(account)), True)


@pytest.mark.parametrize("target", ["", "malformed", str(uuid4())])
def test_explicit_authority_required_for_new_mints(account, provider, target):
    response = issue(account, device_id=target)
    assert response.status_code == 403
    assert response.headers.get("x-build-rtc-access") == "refused"
    assert not rows(account)


@pytest.mark.parametrize("ending", ["disable", "remove_membership", "revoke_device", "epoch"])
def test_bridge_rechecks_authority_after_all_turn_logins_expire(account, provider, ending):
    session = issue(account).json()["rtc_session_id"]
    sweep(account, utc_now() + timedelta(minutes=11))
    assert not rows(account)
    check(account, session, True)
    if ending == "epoch":
        async def replace(db):
            await db.execute(update(Device).where(Device.id == account.device).values(authorization_epoch=1))
            await db.commit()
        on_database(account.client, replace)
    else:
        getattr(account, ending)()
    check(account, session, False)
    if ending == "epoch":
        assert issue(account).json()["rtc_session_id"] != session
    else:
        assert issue(account).status_code == 403


def test_direct_session_refusal_is_signin_scoped_even_with_no_key(account, monkeypatch):
    monkeypatch.delenv(ice_servers.CF_TURN_KEY_ID_ENV, raising=False)
    monkeypatch.setattr(ice_servers, "ice_servers", provider_ice_servers)
    client = account.client
    response = issue(account).json()
    session = response.pop("rtc_session_id")
    assert response == {"iceServers": ice_servers.STUN_ONLY}
    assert not rows(account)
    first = cookie_snapshot(client)
    real_login(client, "disabled@example.com")
    second = issue(account).json()["rtc_session_id"]
    assert second != session
    restore(client, first)
    client.post("/auth/logout", data={"_csrf": csrf(client.get("/auth/logout"))}, follow_redirects=False)
    client.cookies.clear()
    check(account, session, False)
    check(account, second, True)
    restore(client, first)
    response = issue(account)
    assert response.status_code == 401
    assert response.headers.get("x-build-rtc-access") == "refused"
    client.cookies.clear()
    assert issue(account).headers.get("x-build-rtc-access") == "refused"
    assert "x-build-rtc-access" not in issue(account, turn_renewal="0").headers


def test_desktop_session_follows_refresh_but_never_other_signins(account, provider):
    first = account.exchange_code().json()
    other = account.exchange_code().json()
    client = account.client
    client.cookies.clear()

    def auth(tokens):
        return {"Authorization": "Bearer " + tokens["access_token"]}

    session = issue(account, headers=auth(first)).json()["rtc_session_id"]
    unrelated = issue(account, headers=auth(other)).json()["rtc_session_id"]
    assert session != unrelated
    refreshed = account.refresh(first["refresh_token"]).json()
    assert client.post(LOGOUT, json={}, headers=auth(first)).status_code == 204
    check(account, session, True)
    assert issue(account, headers=auth(refreshed)).json()["rtc_session_id"] == session
    assert client.post(
        LOGOUT, json={}, headers={**auth(refreshed), "X-Build-Sign-Out": "1"},
    ).status_code == 204
    sweep(account, utc_now() + timedelta(days=2))
    check(account, session, False)
    check(account, unrelated, True)


def test_check_distinguishes_bad_proofs_from_unknown_or_refused_sessions(account, provider):
    session = issue(account).json()["rtc_session_id"]
    proof = signed(account, session)
    client = account.client
    client.cookies.clear()
    for wrong in (
        {**proof, "rtc_session_id": str(uuid4())}, {**proof, "device_id": str(uuid4())},
        {**proof, "signature_b64": "bad"}, signed(account, session, age=600),
        {**proof, "timestamp": 2**1200}, {}, [],
    ):
        response = client.post(SESSION, json=wrong)
        assert response.status_code in (400, 401, 404)
        assert "active" not in response.text
        assert PASSWORD not in response.text and session not in response.text
    check(account, str(uuid4()), False)
    check(account, session, True)


def test_logout_while_renewing_refuses_even_the_pending_credential(account, provider, monkeypatch):
    session = issue(account).json()["rtc_session_id"]

    def mint(*args, **kwargs):
        assert account.client.post(LOGOUT, json={}).status_code == 204
        return servers("raced")

    monkeypatch.setattr(ice_servers, "ice_servers", mint)
    response = issue(account)
    assert response.status_code == 401
    assert PASSWORD not in response.text
    check(account, session, False)
    sweep(account)
    assert len(provider) == 2 and "raced" in provider


def test_explicit_desktop_logout_is_independent_of_turn_queue_availability(account, provider, monkeypatch):
    tokens = account.exchange_code().json()
    account.client.cookies.clear()
    headers = {"Authorization": "Bearer " + tokens["access_token"]}
    session = issue(account, headers=headers).json()["rtc_session_id"]

    def queue_unavailable(*args):
        raise RuntimeError("queue unavailable")

    monkeypatch.setattr("buildapp.turn_logins._queue", queue_unavailable)
    assert account.client.post(
        LOGOUT, json={}, headers={**headers, "X-Build-Sign-Out": "1"},
    ).status_code == 204
    check(account, session, False)


def assert_retry(response):
    from datetime import datetime, timezone

    assert response.status_code == 200
    assert "no-store" in response.headers["cache-control"]
    payload = response.json()
    session = payload.pop("rtc_session_id")
    assert session == str(UUID(session))
    notice = payload.pop("turn_notice")
    retry = datetime.fromisoformat(notice.pop("retry_at"))
    assert retry.tzinfo == timezone.utc
    assert 20 <= (retry - utc_now()).total_seconds() <= 31
    assert notice == {"decision": "retry", "reset_at": None}
    assert payload == {"iceServers": ice_servers.STUN_ONLY}
    return session


@pytest.mark.parametrize("stage", ["reserve", "record"])
@pytest.mark.parametrize("reason", ["slow", "refused"])
def test_tracking_failure_preserves_direct_access(account, provider, monkeypatch, stage, reason):
    import asyncio
    from sqlalchemy import text

    if reason == "slow":
        async def slow(*args, **kwargs):
            await asyncio.sleep(2)
            raise AssertionError("tracking timeout did not fire")

        monkeypatch.setattr("buildapp.rtc_controller.TRACKING_TIMEOUT_SECONDS", 0.1, raising=False)
        monkeypatch.setattr(f"buildapp.turn_logins.{stage}", slow)
    else:
        async def deny(db):
            before_insert = text("""
                CREATE TRIGGER fail_tracking BEFORE INSERT ON turn_logins
                BEGIN SELECT RAISE(ABORT, 'cannot persist'); END
            """)
            before_record = text("""
                CREATE TRIGGER fail_tracking BEFORE UPDATE OF username ON turn_logins
                BEGIN SELECT RAISE(ABORT, 'cannot persist'); END
            """)
            await db.execute(before_insert if stage == "reserve" else before_record)
            await db.commit()
        on_database(account.client, deny)
    session = assert_retry(issue(account))
    check(account, session, True)


def test_cloudflare_outage_returns_retry_and_preserves_session(account, provider, monkeypatch):
    session = issue(account).json()["rtc_session_id"]

    def down(*args, **kwargs):
        raise ice_servers.IceServersUnavailable("unavailable")

    monkeypatch.setattr(ice_servers, "ice_servers", down)
    assert assert_retry(issue(account)) == session
    check(account, session, True)


def test_successful_renewal_commits_only_before_and_after_provider(account, provider, monkeypatch):
    from sqlalchemy import select
    from sqlalchemy.ext.asyncio import AsyncSession
    from buildapp import turn_logins, turn_tags
    from buildapp.turn_models import RtcSession, TurnLogin

    transactions = []
    original_tag = turn_tags._account_tag
    original_lock = turn_logins.locked_sign_in
    original_commit = AsyncSession.commit
    issuer = None

    async def lock(db, *args):
        nonlocal issuer
        issuer = db
        transactions.append("account")
        return await original_lock(db, *args)

    async def tag(db, user):
        assert await db.scalar(select(RtcSession.id))
        assert await db.scalar(select(TurnLogin.id))
        transactions.append("tag")
        return await original_tag(db, user)

    async def commit(db):
        if db is issuer:
            transactions.append("commit")
        return await original_commit(db)

    def mint(*args, **kwargs):
        transactions.append("mint")
        return servers("fixture")

    monkeypatch.setattr(turn_logins, "locked_sign_in", lock)
    monkeypatch.setattr(turn_tags, "_account_tag", tag)
    monkeypatch.setattr(AsyncSession, "commit", commit)
    monkeypatch.setattr(ice_servers, "ice_servers", mint)
    assert issue(account).status_code == 201
    assert transactions == ["account", "tag", "commit", "mint", "commit"]


def test_rtc_denial_during_renewal_stops_all_mints_and_reconciles_active_logins(account, provider, monkeypatch):
    from buildapp.models import AccountPolicy

    session = issue(account).json()["rtc_session_id"]

    async def withdraw(db):
        await db.merge(AccountPolicy(id=account.user, build_webrtc=False))
        await db.commit()

    def mint(*args, **kwargs):
        on_database(account.client, withdraw)
        return servers("raced")

    monkeypatch.setattr(ice_servers, "ice_servers", mint)
    response = issue(account)
    assert response.status_code == 403 and PASSWORD not in response.text
    check(account, session, False)
    monkeypatch.setattr(ice_servers, "ice_servers", lambda *a, **kw: pytest.fail("denied mint"))
    for path in (ICE, "/api/gateway-token"):
        for query in ({}, {"device_id": str(account.device)}):
            assert account.client.post(path, params=query).status_code == 403
    assert issue(account).status_code == 403
    sweep(account)
    assert len(provider) == 2 and "raced" in provider


@pytest.mark.parametrize("desktop", [False, True])
def test_hosted_bridge_after_upgrade_and_operator_withdrawal(account, provider, monkeypatch, desktop):
    from contextlib import asynccontextmanager

    from buildapp import account_policy
    from buildapp.models import AccountPolicy
    from buildapp.test_disabled_account_access import RELAY
    from buildapp.test_hosted_tunnel_claim import HOSTED, submit

    async def configure(db):
        device = await db.get(Device, account.device)
        device.hosted_ready_once = True
        db.add(AccountPolicy(id=account.user, tunnel_access=True))
        await db.commit()
        await submit(db, device, account.identity, HOSTED | {"independent_rtc": True})

    on_database(account.client, configure)
    if desktop:
        account.client.cookies.clear()
    headers = account.desktop if desktop else {}
    relay = f"/internal/devices/{account.device}"
    assert account.client.get(relay, headers=RELAY).json()["rtc_allowed"]
    transport = account.client.get("/api/devices", headers=headers).json()["devices"][0]["transport"]
    assert not transport["rtc_allowed"] and transport["build_webrtc"]
    gateway = account.client.post("/api/gateway-token", headers=headers, params={"device_id": str(account.device)})
    assert gateway.status_code == 201
    validate = f"/internal/gateway-token/{gateway.json()['token']}"
    assert account.client.get(validate, headers=RELAY).status_code == 200
    session = issue(account, headers=headers).json()["rtc_session_id"]

    async def change(db):
        @asynccontextmanager
        async def local_session(*args):
            yield db

        monkeypatch.setattr(account_policy, "policy_session", local_session)
        await account_policy.set_policy("fixture", account.user, "test", build_webrtc=False)
        assert (await db.get(AccountPolicy, account.user)).tunnel_access

    on_database(account.client, change)
    assert not account.client.get(relay, headers=RELAY).json()["rtc_allowed"]
    assert account.client.get(validate, headers=RELAY).status_code == 404
    assert issue(account, headers=headers).status_code == 403
    assert rows(account)[0].retry_at is not None
    check(account, session, False)
    sweep(account)
    assert len(provider) == 1
