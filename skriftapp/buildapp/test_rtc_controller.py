"""The ICE-servers route: browser/desktop-authenticated by the shared guard, answering
the minted array under ``iceServers``, and turning a Cloudflare failure into a
502 rather than a silently degraded list.

Cloudflare is never called — ``ice_servers`` is replaced at the seam it exposes.
"""

from __future__ import annotations

import asyncio
import re
from types import SimpleNamespace

import pytest
from litestar.handlers import HTTPRouteHandler
from litestar.status_codes import (
    HTTP_201_CREATED,
    HTTP_401_UNAUTHORIZED,
    HTTP_403_FORBIDDEN,
    HTTP_502_BAD_GATEWAY,
)
from litestar.testing import TestClient

from skrift.auth.tokens import create_signed_token

from buildapp import ice_servers as ice_servers_module
from buildapp.alpha_membership import INVITE_ONLY_DETAIL
from buildapp.db_test_support import (
    asgi_app,
    in_memory_session_maker,
    revoke_every_invite,
    session_backend_config,
    sign_in,
    sign_in_member as enroll,
    sign_out,
)
from buildapp.desktop_auth import DESKTOP_CLIENT_ID, build_auth_guard
from buildapp.ice_servers import (
    CF_TURN_KEY_API_TOKEN_ENV,
    CF_TURN_KEY_ID_ENV,
    STUN_ONLY,
    IceServersUnavailable,
)
from buildapp.models import Device
from buildapp.rtc_controller import ICE_SERVERS_ROUTE_PATH, RtcController

KEY_ID = "key-abc"
API_TOKEN = "token-xyz"
OAUTH_SECRET = "test-server-secret-for-desktop-access-tokens"
MINTED_SERVERS = [
    {
        "urls": ["turn:turn.cloudflare.com:3478?transport=udp"],
        "username": "minted-username",
        "credential": "minted-credential",
    }
]


def sign_in_member(client):
    user = enroll(client)
    async def pair():
        async with client.app.state.make_session() as db:
            db.add(Device(name="legacy", owner_user_id=user, approved=True,
                          identity_public_key_b64="public", transport_public_key_b64="public"))
            await db.commit()

    with client.portal() as portal:
        portal.call(pair)
    # Real signed sessions pre-dating HTTP bindings carry the login CSRF token.
    client.set_session_data({**client.get_session_data(), "_csrf_token": "legacy-login"})
    return user


@pytest.fixture(autouse=True)
def no_turn_key(monkeypatch):
    monkeypatch.delenv(CF_TURN_KEY_ID_ENV, raising=False)
    monkeypatch.delenv(CF_TURN_KEY_API_TOKEN_ENV, raising=False)


def _configure_key(monkeypatch) -> None:
    monkeypatch.setenv(CF_TURN_KEY_ID_ENV, KEY_ID)
    monkeypatch.setenv(CF_TURN_KEY_API_TOKEN_ENV, API_TOKEN)


def _route_handler() -> HTTPRouteHandler:
    return next(
        handler
        for handler in vars(RtcController).values()
        if isinstance(handler, HTTPRouteHandler)
        and ICE_SERVERS_ROUTE_PATH in handler.paths
    )


def test_the_minted_array_is_answered_under_ice_servers(client, monkeypatch):
    sign_in_member(client)
    _configure_key(monkeypatch)
    asked = []

    def fake_ice_servers(key_id, api_token, *, custom_identifier):
        asked.append((key_id, api_token, custom_identifier))
        return MINTED_SERVERS

    monkeypatch.setattr(ice_servers_module, "ice_servers", fake_ice_servers)
    assert client.post(ICE_SERVERS_ROUTE_PATH).json() == {"iceServers": MINTED_SERVERS}
    assert client.post(ICE_SERVERS_ROUTE_PATH).json() == {"iceServers": MINTED_SERVERS}
    tag = asked[0][2]
    assert re.fullmatch("[0-9a-f]{32}", tag)
    assert asked == [(KEY_ID, API_TOKEN, tag)] * 2


def test_without_a_configured_key_the_answer_is_stun_only(client):
    sign_in_member(client)
    assert client.post(ICE_SERVERS_ROUTE_PATH).json() == {"iceServers": STUN_ONLY}


def test_a_cloudflare_failure_is_a_502_not_a_degraded_list(client, monkeypatch):
    sign_in_member(client)
    _configure_key(monkeypatch)

    def failing_ice_servers(key_id: str, api_token: str, **kwargs) -> list[dict]:
        raise IceServersUnavailable("cloudflare answered 403 for TURN credentials")

    monkeypatch.setattr(ice_servers_module, "ice_servers", failing_ice_servers)
    response = client.post(ICE_SERVERS_ROUTE_PATH)
    assert response.status_code == HTTP_502_BAD_GATEWAY
    assert "403" in response.json()["detail"]


def test_the_route_carries_the_shared_browser_and_desktop_guard():
    assert _route_handler().guards == [build_auth_guard]


@pytest.fixture()
def client(monkeypatch):
    monkeypatch.setattr(
        "buildapp.desktop_auth.get_settings",
        lambda: SimpleNamespace(secret_key=OAUTH_SECRET),
    )
    session_config = session_backend_config()
    app = asgi_app(
        [RtcController],
        session_maker=in_memory_session_maker(),
        session_config=session_config,
    )
    with TestClient(app=app, session_config=session_config) as test_client:
        yield test_client


def _desktop_headers(client, user_id):
    token = create_signed_token(
        {
            "type": "access",
            "client_id": DESKTOP_CLIENT_ID,
            "scope": "openid profile email",
            "user_id": str(user_id),
        },
        OAUTH_SECRET,
        900,
    )
    sign_out(client)
    return {"Authorization": f"Bearer {token}"}


@pytest.mark.parametrize("desktop", [False, True], ids=["browser", "desktop"])
def test_a_member_gets_minted_ice_servers(client, monkeypatch, desktop):
    user_id = sign_in_member(client)
    headers = _desktop_headers(client, user_id) if desktop else {}
    _configure_key(monkeypatch)
    monkeypatch.setattr(
        ice_servers_module, "ice_servers", lambda *_, **kwargs: MINTED_SERVERS
    )

    response = client.post(ICE_SERVERS_ROUTE_PATH, headers=headers)

    assert response.status_code == HTTP_201_CREATED
    assert response.json() == {"iceServers": MINTED_SERVERS}
    assert API_TOKEN not in response.text


@pytest.mark.parametrize("desktop", [False, True], ids=["browser", "desktop"])
@pytest.mark.parametrize("revoked", [False, True], ids=["uninvited", "revoked"])
def test_accounts_outside_the_alpha_are_refused_before_minting(
    client, monkeypatch, desktop, revoked
):
    if revoked:
        user_id = sign_in_member(client)
        revoke_every_invite(client)
    else:
        user_id = sign_in(client, "uninvited@example.com")
    headers = _desktop_headers(client, user_id) if desktop else {}

    mint_calls = []

    def unexpected_mint(*args, **kwargs):
        mint_calls.append(args)
        return []

    monkeypatch.setattr(ice_servers_module, "ice_servers", unexpected_mint)
    response = client.post(ICE_SERVERS_ROUTE_PATH, headers=headers)
    assert response.status_code == HTTP_403_FORBIDDEN
    assert response.json()["detail"] == INVITE_ONLY_DETAIL
    assert mint_calls == []


@pytest.mark.parametrize("authorization", [None, "Bearer invalid-desktop-token"])
def test_an_unauthenticated_request_is_rejected_by_the_guard(
    client, monkeypatch, authorization
):
    mint_calls = []

    def unexpected_mint(*args, **kwargs):
        mint_calls.append(args)
        return []

    monkeypatch.setattr(ice_servers_module, "ice_servers", unexpected_mint)
    headers = {"Authorization": authorization} if authorization else {}
    assert (
        client.post(ICE_SERVERS_ROUTE_PATH, headers=headers).status_code
        == HTTP_401_UNAUTHORIZED
    )
    assert mint_calls == []


def test_blocked_tag_lookup_keeps_the_legacy_mint(client, monkeypatch, caplog):
    user = sign_in_member(client)
    _configure_key(monkeypatch)
    asked = []

    async def blocked(*args):
        await asyncio.Event().wait()

    def mint(*args, custom_identifier):
        asked.append(custom_identifier)
        return MINTED_SERVERS

    monkeypatch.setattr("buildapp.turn_tags._account_tag", blocked)
    monkeypatch.setattr("buildapp.turn_tags.TAG_TIMEOUT_SECONDS", 0.01)
    monkeypatch.setattr(ice_servers_module, "ice_servers", mint)
    assert client.post(ICE_SERVERS_ROUTE_PATH).json() == {"iceServers": MINTED_SERVERS}
    assert asked == [None]
    assert "TURN tag skipped (timeout)" in caplog.text
    assert str(user) not in caplog.text and "minted-username" not in caplog.text


def test_cold_tag_shares_the_pending_login_transaction(client, monkeypatch):
    from buildapp import turn_tags
    from buildapp.turn_models import TurnLogin
    from sqlalchemy import select

    sign_in_member(client)
    _configure_key(monkeypatch)
    original = turn_tags._account_tag
    pending = []
    tags = []

    async def cold(db, user):
        pending.append(await db.scalar(select(TurnLogin.id)))
        await asyncio.sleep(0.55)
        return await original(db, user)

    def mint(*args, custom_identifier):
        tags.append(custom_identifier)
        return MINTED_SERVERS

    monkeypatch.setattr(turn_tags, "_account_tag", cold)
    monkeypatch.setattr(ice_servers_module, "ice_servers", mint)
    assert client.post(ICE_SERVERS_ROUTE_PATH).json() == {"iceServers": MINTED_SERVERS}
    assert pending[0] and tags[0]
