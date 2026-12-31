"""Exercise actual issuer routes and independent worker transactions with fake TURN."""

from datetime import timedelta
from threading import Event, Thread
from uuid import uuid4

import pytest
from skrift.db.models.role import RolePermission
from skrift.db.models.user import User
from sqlalchemy import delete, select, update

from buildapp import ice_servers, invites, turn_logins, turn_revoke_http
from buildapp.bridge_http_test_support import cookie_snapshot, csrf, real_login, restore
from buildapp.clock import utc_now
from buildapp.db_test_support import add_account, add_member
from buildapp.models import Device, Invite
from buildapp.skrift_app_test_support import on_database
from buildapp.test_disabled_account_access import account as account, skrift_app as skrift_app
from buildapp import test_usage_admin
from buildapp.turn_models import TurnLogin
from buildapp.db_test_support import session_maker_for

admin_client = test_usage_admin.client
ICE = "/api/rtc/ice-servers"
LOGOUT = "/api/bridge-http/logout"
PASSWORD = "private-turn-password"
USERNAME = "opaque:/?#% +" + "ü" * 113


def servers(username):
    server = {"urls": ["turn:example.test"], "username": username, "credential": PASSWORD}
    return [*ice_servers.STUN_ONLY, server, dict(server, urls=["turns:example.test"])]


@pytest.fixture
def provider(account, monkeypatch):
    monkeypatch.setenv(ice_servers.CF_TURN_KEY_ID_ENV, "test-key")
    monkeypatch.setenv(ice_servers.CF_TURN_KEY_API_TOKEN_ENV, "test-token")
    names = iter([USERNAME, "second", "third", "fourth"])
    monkeypatch.setattr(ice_servers, "ice_servers", lambda *a, **kw: servers(next(names)))
    sent = []

    def revoke(key, token, name):
        assert (key, token) == ("test-key", "test-token")
        sent.append(name)
        return True

    monkeypatch.setattr(turn_revoke_http, "revoke", revoke)
    return sent


def mint(account, headers=None, device=None):
    return account.client.post(ICE, params={"device_id": str(device or account.device)}, headers=headers)


def rows(account):
    async def read(db):
        return list(await db.scalars(select(TurnLogin).order_by(TurnLogin.issued_at)))
    return on_database(account.client, read)


def sweep(account, now=None):
    async def run(db):
        await turn_logins.sweep(session_maker_for(db.bind), now or utc_now())
    on_database(account.client, run)


def test_device_removal_survives_restart_and_preserves_siblings(account, provider, caplog):
    async def sibling(db):
        other = Device(name="other", approved=True, owner_user_id=account.user,
                       identity_public_key_b64="public", transport_public_key_b64="public")
        db.add(other)
        await db.commit()
        return other.id

    other = on_database(account.client, sibling)
    response = mint(account)
    assert response.json() == {"iceServers": servers(USERNAME)}
    assert "no-store" in response.headers["cache-control"]
    assert mint(account, device=other).status_code == 201
    first, second = rows(account)
    assert (first.user_id, first.device_id, first.username) == (account.user, account.device, USERNAME)
    assert first.expires_at - first.issued_at == timedelta(seconds=ice_servers.TTL_SECONDS)
    assert PASSWORD not in str(vars(first)) and USERNAME not in repr(first)
    assert account.client.post(f"/api/devices/{account.device}/revoke").status_code == 201
    assert provider == []
    # No task or process-local queue from the original request survives.
    sweep(account)
    sweep(account)
    assert provider == [USERNAME]
    assert USERNAME not in caplog.text and PASSWORD not in caplog.text
    sweep(account, second.expires_at)
    assert not rows(account)


@pytest.mark.parametrize("ending", ["disable", "delete", "invite", "admin", "role_retained"])
def test_access_rechecked_outside_the_request_even_for_framework_changes(account, provider, ending):
    assert mint(account).status_code == 201

    async def change(db):
        if ending == "disable":
            await db.execute(update(User).where(User.id == account.user).values(is_active=False))
        elif ending == "delete":
            await db.execute(delete(User).where(User.id == account.user))
        else:
            if ending in ("admin", "role_retained"):
                from skrift.db.models.role import user_roles
                admin = await add_account(db, "admin@example.com", administrator=True)
                role = await db.scalar(select(user_roles.c.role_id).where(user_roles.c.user_id == admin))
                await db.execute(user_roles.insert().values(user_id=account.user, role_id=role))
            invite = await db.scalar(select(Invite).where(Invite.redeemed_by == account.user))
            await invites.revoke_invite(db, invite.id, utc_now())
            if ending == "admin":
                await db.execute(delete(RolePermission))
        await db.commit()

    on_database(account.client, change)
    sweep(account)
    assert provider == ([] if ending == "role_retained" else [USERNAME])


def test_browser_logout_is_csrf_checked_session_scoped_and_final(account, provider):
    client = account.client
    assert mint(account).status_code == 201
    first = cookie_snapshot(client)
    _, second = real_login(client, "disabled@example.com")
    assert mint(account).status_code == 201
    restore(client, first)
    client.post("/auth/logout", data={"_csrf": "wrong"}, follow_redirects=False)
    sweep(account)
    assert not provider
    client.post("/auth/logout", data={"_csrf": csrf(client.get("/auth/logout"))}, follow_redirects=False)
    sweep(account)
    assert provider == [USERNAME]
    restore(client, first)
    assert mint(account).json() == {"iceServers": ice_servers.STUN_ONLY}
    restore(client, second)
    assert mint(account).json() == {"iceServers": servers("third")}


def test_desktop_logout_across_refresh_leaves_other_signins_live(account, provider):
    first = account.exchange_code().json()
    other = account.exchange_code().json()
    account.client.cookies.clear()

    def headers(tokens):
        return {"Authorization": "Bearer " + tokens["access_token"]}

    assert mint(account, headers(first)).status_code == 201
    assert mint(account, headers(other)).status_code == 201
    refreshed = account.refresh(first["refresh_token"]).json()
    assert mint(account, headers(refreshed)).status_code == 201
    sweep(account)
    assert not provider
    assert account.client.post(
        LOGOUT, json={}, headers={**headers(refreshed), "X-Build-Sign-Out": "1"},
    ).status_code == 204
    sweep(account)
    assert sorted(provider) == sorted([USERNAME, "third"])
    assert mint(account, headers(first)).json() == {"iceServers": ice_servers.STUN_ONLY}
    assert mint(account, headers(other)).json() == {"iceServers": servers("fourth")}


def test_retry_after_outage_or_abandoned_claim_and_cancel_on_expiry(account, provider, monkeypatch, caplog):
    assert mint(account).status_code == 201
    account.disable()
    now = utc_now()

    def down(*args):
        raise TimeoutError(USERNAME)

    with monkeypatch.context() as fake:
        fake.setattr(turn_revoke_http, "revoke", down)
        sweep(account, now)
    assert USERNAME not in caplog.text
    sweep(account, now)
    assert provider == []
    sweep(account, now + timedelta(minutes=2))
    assert provider == [USERNAME]
    sweep(account, now + timedelta(days=1))
    assert rows(account) == []


@pytest.mark.parametrize("ending", ["disable", "device", "logout", "account"])
def test_access_ends_while_cloudflare_is_minting(account, provider, monkeypatch, ending):
    started, release = Event(), Event()
    responses = []

    def paused(*args, **kwargs):
        started.set()
        assert release.wait(10)
        return servers(USERNAME)

    monkeypatch.setattr(ice_servers, "ice_servers", paused)
    request = Thread(target=lambda: responses.append(mint(account)))
    request.start()
    try:
        assert started.wait(5)
        if ending == "disable":
            account.disable()
        elif ending == "device":
            assert account.client.post(f"/api/devices/{account.device}/revoke").status_code == 201
        elif ending == "logout":
            assert account.client.post(LOGOUT, json={}).status_code == 204
        else:
            async def stop(db):
                await turn_logins.revoke_account(db, account.user)
                await db.commit()
            on_database(account.client, stop)
    finally:
        release.set()
        request.join(10)
    assert responses[0].json() == {"iceServers": ice_servers.STUN_ONLY}
    sweep(account)
    assert provider == [USERNAME]


def test_legacy_unscoped_and_invalid_targets(account, provider):
    assert account.client.post(ICE).json() == {"iceServers": servers(USERNAME)}
    assert rows(account)[0].device_id == account.device
    assert mint(account, device=uuid4()).json() == {"iceServers": ice_servers.STUN_ONLY}
    assert account.client.post(f"/api/devices/{account.device}/revoke").status_code == 201
    sweep(account)
    assert provider == [USERNAME]
    assert account.client.post(ICE).json() == {"iceServers": ice_servers.STUN_ONLY}


def test_account_call_respects_transaction_and_other_members(account, provider):
    assert mint(account).status_code == 201
    second, _ = real_login(account.client, "other@example.com")

    async def enroll(db):
        await add_member(db, second, "other@example.com")
        db.add(Device(name="other", owner_user_id=second, approved=True,
                      identity_public_key_b64="public", transport_public_key_b64="public"))
        await db.commit()
    on_database(account.client, enroll)
    assert account.client.post(ICE).json() == {"iceServers": servers("second")}

    async def stop(db):
        await turn_logins.revoke_account(db, account.user)
        await db.rollback()
    on_database(account.client, stop)
    sweep(account)
    assert not provider

    async def commit(db):
        await turn_logins.revoke_account(db, account.user)
        await turn_logins.revoke_account(db, account.user)
        await db.commit()
    on_database(account.client, commit)
    sweep(account)
    assert provider == [USERNAME]


@pytest.mark.parametrize("name", ["", None, 12, "x" * 127])
def test_never_releases_untrackable_credential(account, provider, monkeypatch, name):
    monkeypatch.setattr(ice_servers, "ice_servers", lambda *a, **kw: servers(name))
    response = mint(account)
    assert response.json() == {"iceServers": ice_servers.STUN_ONLY}
    assert PASSWORD not in response.text


def install_cookie(client, values):
    client.cookies.clear()
    backend = client.session_backend
    for cookie in backend._create_session_cookies(backend.dump_data(values)):
        client.cookies.set(cookie.key, cookie.value, domain="testserver.local", path="/")


def test_unbound_cookie_falls_back_without_sending_to_provider(account, provider):
    from skrift.auth.session_keys import SESSION_USER_ID

    install_cookie(account.client, {SESSION_USER_ID: str(account.user)})
    assert mint(account).json() == {"iceServers": ice_servers.STUN_ONLY}
    assert not rows(account)


def test_legacy_cookie_uses_separate_logout_binding(account, provider):
    from buildapp.desktop_auth import BRIDGE_ACCOUNT_KEY, BRIDGE_BINDING_KEY

    client = account.client
    session = client.get_session_data()
    del session[BRIDGE_BINDING_KEY], session[BRIDGE_ACCOUNT_KEY]
    install_cookie(client, session)
    old = cookie_snapshot(client)
    assert mint(account).json() == {"iceServers": servers(USERNAME)}
    assert BRIDGE_BINDING_KEY not in client.get_session_data()
    client.post("/auth/logout", data={"_csrf": csrf(client.get("/auth/logout"))}, follow_redirects=False)
    sweep(account)
    assert provider == [USERNAME]
    restore(client, old)
    assert mint(account).json() == {"iceServers": ice_servers.STUN_ONLY}


@pytest.mark.parametrize("via_route", [True, False])
def test_ambiguous_legacy_mints_revoked_with_either_device(account, provider, via_route):
    async def pair(db):
        db.add(Device(name="other", owner_user_id=account.user, approved=True,
                      identity_public_key_b64="public", transport_public_key_b64="public"))
        await db.commit()

    on_database(account.client, pair)
    assert account.client.post(ICE).json() == {"iceServers": servers(USERNAME)}
    assert rows(account)[0].device_id is None
    if via_route:
        assert account.client.post(f"/api/devices/{account.device}/revoke").status_code == 201
    else:
        account.revoke_device()  # Bypass the handler, as if enqueueing failed.
    sweep(account)
    assert provider == [USERNAME]


def test_tracking_write_failure_releases_no_login(account, provider, caplog):
    from sqlalchemy import text

    async def fail(db):
        await db.execute(text("""
            CREATE TRIGGER fail_record BEFORE UPDATE OF username ON turn_logins
            BEGIN SELECT RAISE(ABORT, 'cannot persist'); END
        """))
        await db.commit()

    on_database(account.client, fail)
    assert mint(account).json() == {"iceServers": ice_servers.STUN_ONLY}
    assert USERNAME not in caplog.text and PASSWORD not in caplog.text


def test_failed_provider_attempt_is_retained_when_key_changes(account, provider, monkeypatch):
    assert mint(account).status_code == 201
    account.disable()
    now = utc_now()
    with monkeypatch.context() as wrong_key:
        wrong_key.setenv(ice_servers.CF_TURN_KEY_ID_ENV, "other-key")
        sweep(account, now)
    assert not provider
    sweep(account, now)
    assert provider == [USERNAME]


@pytest.mark.parametrize("event", ["access_revoke", "refresh_family_revoke"])
def test_oauth_revocation_reconciled_for_one_signin(account, provider, event):
    tokens = account.exchange_code().json()
    other = account.exchange_code().json()
    client = account.client
    client.cookies.clear()
    for pair in (tokens, other):
        assert mint(account, {"Authorization": "Bearer " + pair["access_token"]}).status_code == 201
    if event == "access_revoke":
        assert client.post("/oauth/revoke", data={"token": tokens["access_token"]}).status_code == 200
    else:
        refresh = tokens["refresh_token"]
        assert account.refresh(refresh).status_code == 200
        sweep(account)
        assert not provider
        assert account.refresh(refresh).status_code == 400
    sweep(account)
    assert provider == [USERNAME]


def test_login_is_private_across_usage_and_admin_views(account, provider, monkeypatch, admin_client):
    from buildapp.db_test_support import sign_in
    from sqlalchemy.orm import make_transient

    marker = "private-turn-username"
    monkeypatch.setattr(ice_servers, "ice_servers", lambda *a, **kw: servers(marker))
    assert mint(account).json() == {"iceServers": servers(marker)}
    usage = account.client.get("/api/usage")
    assert usage.status_code == 200 and marker not in usage.text and PASSWORD not in usage.text

    # Skrift's administrator guard requires the fixed session maker key used
    # by the admin fixture. Exercise all three views with a real login record.
    user = sign_in(admin_client, "operator@example.com", administrator=True)
    login, = rows(account)
    make_transient(login)
    login.user_id = user
    test_usage_admin.persist(admin_client, login)
    for path in ("/api/admin/usage", "/admin/usage", f"/admin/usage/{user}"):
        response = admin_client.get(path)
        assert response.status_code == 200
        assert marker not in response.text and PASSWORD not in response.text


def test_retiring_old_token_preserves_refreshed_signin(account, provider):
    first = account.exchange_code().json()
    current = account.refresh(first["refresh_token"]).json()
    account.client.cookies.clear()
    prior = {"Authorization": "Bearer " + first["access_token"]}
    assert mint(account, prior).status_code == 201
    assert account.client.post(LOGOUT, json={}, headers=prior).status_code == 204
    headers = {"Authorization": "Bearer " + current["access_token"]}
    assert mint(account, headers).json() == {"iceServers": servers("second")}
    sweep(account)
    assert provider == [USERNAME]
