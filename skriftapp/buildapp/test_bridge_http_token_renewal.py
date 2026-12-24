"""A routine desktop token refresh keeps the bridge sign-in it already has.

The desktop app replaces its access token every few minutes. It proves both the
new token and the one it replaces, and only then does the server move that one
bridge sign-in ("family") to the new token. Everything else still needs a fresh
discovery.
"""

import json
import logging
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from uuid import UUID, uuid4

import pytest
from litestar.di import Provide
from litestar.exceptions import NotAuthorizedException
from litestar.testing import TestClient
from skrift.auth.tokens import create_signed_token, verify_signed_token
from skrift.config import get_settings
from skrift.db.services import oauth2_service

from buildapp import bridge_http_auth as auth
from buildapp.bridge_http_controller import BridgeHttpController
from buildapp.clock import utc_now
from buildapp.db_test_support import asgi_app, in_memory_session_maker, session_backend_config
from buildapp.desktop_auth import DESKTOP_CLIENT_ID
from buildapp.models import BridgeHttpFamily
from buildapp.test_bridge_http_auth import ISSUER, mint_for_client, registered, signed
from buildapp.test_bridge_http_controller import authenticated_adapter_context


def desktop_binding(seconds=60, jti=None):
    return f"desktop:{jti or uuid4().hex}:{int(utc_now().timestamp()) + seconds}"


async def renew(db, user, device, minted, binding, previous=None, *, epoch="epoch-one", issuer=ISSUER):
    return await auth.renew(
        db, user, binding, device.id, minted["family_id"], epoch, issuer, utc_now(),
        previous_binding=previous,
    )


async def active(db, device, key, minted):
    token = minted["access_token"]
    assertion = signed(key, device, "introspection", token_hash=auth.hash_token(token))
    return (await auth.introspect(db, token, assertion, ISSUER, utc_now()))["active"]


async def stored_family(db, minted):
    return await db.get(BridgeHttpFamily, UUID(minted["family_id"]), populate_existing=True)


async def revoke_token(db, binding):
    _, jti, exp = binding.split(":")
    await oauth2_service.revoke_token(
        db, jti, "access", datetime.fromtimestamp(int(exp), timezone.utc)
    )


@pytest.mark.asyncio
async def test_a_refresh_moves_the_same_family_to_the_new_token(db):
    user, device, key = await registered(db)
    old, new = desktop_binding(60), desktop_binding(900)
    first = await mint_for_client(db, user, device, key, old)
    neighbour = await mint_for_client(db, user, device, key, old)

    moved = await renew(db, user, device, first, new, old)

    assert moved["family_id"] == first["family_id"]
    assert moved["access_token"] != first["access_token"]
    # The new credential is no longer cut short by the old token's last minute.
    assert moved["expires_at"] > int(old.rsplit(":", 1)[1])
    family = await stored_family(db, first)
    assert (family.client_binding, family.parent_jti) == (new, new.split(":")[1])
    assert int(family.parent_expires_at.timestamp()) == int(new.rsplit(":", 1)[1])
    assert await active(db, device, key, moved)
    assert await active(db, device, key, first)
    # Only the family that was asked for moves.
    assert (await stored_family(db, neighbour)).client_binding == old


@pytest.mark.asyncio
async def test_a_repeated_or_competing_move_only_issues_another_credential(db):
    user, device, key = await registered(db)
    old, new = desktop_binding(60), desktop_binding(900)
    minted = await mint_for_client(db, user, device, key, old)
    first = await renew(db, user, device, minted, new, old)
    again = await renew(db, user, device, minted, new, old)
    plain = await renew(db, user, device, minted, new)
    assert len({first["access_token"], again["access_token"], plain["access_token"]}) == 3
    with pytest.raises(NotAuthorizedException):
        await renew(db, user, device, minted, old)


@pytest.mark.asyncio
@pytest.mark.parametrize("ended_by", ["revoked-token", "logout"])
async def test_a_moved_sign_in_ends_with_the_new_token_not_the_old_one(db, ended_by):
    user, device, key = await registered(db)
    old, new = desktop_binding(60), desktop_binding(900)
    minted = await mint_for_client(db, user, device, key, old)
    moved = await renew(db, user, device, minted, new, old)

    async def end(binding):
        if ended_by == "logout":
            await auth.revoke_client(db, user, binding, utc_now())
        else:
            await revoke_token(db, binding)

    await end(old)
    assert await active(db, device, key, moved)
    await end(new)
    assert not await active(db, device, key, moved)
    with pytest.raises(NotAuthorizedException):
        await renew(db, user, device, minted, new)


@pytest.mark.asyncio
@pytest.mark.parametrize("which", ["old", "new"])
@pytest.mark.parametrize("ended_by", ["revoked-token", "logout"])
async def test_a_move_is_refused_once_either_token_has_ended(db, which, ended_by):
    user, device, key = await registered(db)
    old, new = desktop_binding(60), desktop_binding(900)
    minted = await mint_for_client(db, user, device, key, old)
    ended = {"old": old, "new": new}[which]
    if ended_by == "logout":
        await auth.revoke_client(db, user, ended, utc_now())
        # Keep the family itself alive so only the ended token can refuse.
        (await stored_family(db, minted)).revoked_at = None
        await db.flush()
    else:
        await revoke_token(db, ended)
    with pytest.raises(NotAuthorizedException):
        await renew(db, user, device, minted, new, old)
    assert (await stored_family(db, minted)).client_binding == old


@pytest.mark.asyncio
async def test_a_sign_out_that_beat_the_move_leaves_nothing_active(db):
    user, device, key = await registered(db)
    old, new = desktop_binding(60), desktop_binding(900)
    minted = await mint_for_client(db, user, device, key, old)
    for binding in (old, new):
        await auth.revoke_client(db, user, binding, utc_now())
    with pytest.raises(NotAuthorizedException):
        await renew(db, user, device, minted, new, old)
    assert not await active(db, device, key, minted)


@pytest.mark.asyncio
async def test_tokens_only_move_forward(db):
    user, device, key = await registered(db)
    older, newer = desktop_binding(300), desktop_binding(600)
    minted = await mint_for_client(db, user, device, key, newer)
    same_expiry = f"desktop:{uuid4().hex}:{newer.rsplit(':', 1)[1]}"
    for replacement in (older, same_expiry):
        with pytest.raises(NotAuthorizedException):
            await renew(db, user, device, minted, replacement, newer)
    assert (await stored_family(db, minted)).client_binding == newer


@pytest.mark.asyncio
async def test_browser_sign_ins_never_move(db):
    user, device, key = await registered(db)
    browser, other_browser = "browser:session-one", "browser:another-session"
    desktop = desktop_binding(900)
    from_browser = await mint_for_client(db, user, device, key, browser)
    from_desktop = await mint_for_client(db, user, device, key, desktop_binding(60))
    old_desktop = (await stored_family(db, from_desktop)).client_binding
    for minted, new, old in (
        (from_browser, desktop, browser),
        (from_browser, other_browser, browser),
        (from_desktop, browser, old_desktop),
    ):
        with pytest.raises(NotAuthorizedException):
            await renew(db, user, device, minted, new, old)
        assert (await stored_family(db, minted)).client_binding == old


@pytest.mark.asyncio
async def test_a_move_names_one_exact_family_of_that_token_account_and_device(db):
    user, device, key = await registered(db)
    other_user, other_device, other_key = await registered(db, "other@example.com")
    old, new, unrelated = desktop_binding(60), desktop_binding(900), desktop_binding(60)
    mine = await mint_for_client(db, user, device, key, old)
    unrelated_family = await mint_for_client(db, user, device, key, unrelated)
    theirs = await mint_for_client(db, other_user, other_device, other_key, old)
    for as_user, on_device, minted in (
        (user, device, unrelated_family),
        (user, device, theirs),
        (user, other_device, mine),
        (other_user, device, mine),
        (user, device, {"family_id": str(uuid4())}),
        (user, device, {"family_id": "not-a-family"}),
    ):
        with pytest.raises(NotAuthorizedException):
            await renew(db, as_user, on_device, minted, new, old)
    for minted, binding in ((mine, old), (theirs, old), (unrelated_family, unrelated)):
        assert (await stored_family(db, minted)).client_binding == binding


@pytest.mark.asyncio
async def test_a_move_through_another_of_my_own_devices_is_refused(db):
    user, device, key = await registered(db)
    _, second, _ = await registered(db, "other@example.com")
    second.owner_user_id = user
    (await auth._endpoint(db, second.id)).user_id = user
    await db.flush()
    old, new = desktop_binding(60), desktop_binding(900)
    minted = await mint_for_client(db, user, device, key, old)
    with pytest.raises(NotAuthorizedException):
        await renew(db, user, second, minted, new, old)
    assert (await stored_family(db, minted)).client_binding == old


@pytest.mark.asyncio
@pytest.mark.parametrize("stale", ["family", "device", "epoch", "issuer", "endpoint"])
async def test_a_move_never_writes_a_family_that_could_not_renew(db, stale):
    user, device, key = await registered(db)
    old, new = desktop_binding(60), desktop_binding(900)
    minted = await mint_for_client(db, user, device, key, old)
    request = {}
    if stale == "family":
        await auth.revoke_family(db, user, old, device.id, minted["family_id"], utc_now())
    elif stale == "device":
        device.authorization_epoch += 1
    elif stale == "endpoint":
        (await auth._endpoint(db, device.id)).enabled = False
    else:
        request = {"epoch": {"epoch": "epoch-two"}, "issuer": {"issuer": "https://other.example"}}[stale]
    await db.flush()
    with pytest.raises(NotAuthorizedException):
        await renew(db, user, device, minted, new, old, **request)
    assert (await stored_family(db, minted)).client_binding == old


@pytest.mark.asyncio
async def test_a_lost_delete_then_a_late_move_still_ends_at_sign_out(db):
    """The app gave up on a move and could not reach the server with the old
    token. The move then committed. Sign-out logs both tokens out."""
    user, device, key = await registered(db)
    old, new = desktop_binding(60), desktop_binding(900)
    minted = await mint_for_client(db, user, device, key, old)
    late = await renew(db, user, device, minted, new, old)
    assert await active(db, device, key, late)
    for binding in (new, old):
        await auth.revoke_client(db, user, binding, utc_now())
    assert not await active(db, device, key, late)
    assert not await active(db, device, key, minted)


@pytest.mark.asyncio
async def test_deleting_with_each_token_ends_a_family_whichever_one_holds_it(db):
    """One connection's own fallback: delete with the old token, then the new."""
    user, device, key = await registered(db)
    old, new = desktop_binding(60), desktop_binding(900)
    for moved_first in (False, True):
        minted = await mint_for_client(db, user, device, key, old)
        if moved_first:
            await renew(db, user, device, minted, new, old)
        holder, stranger = (new, old) if moved_first else (old, new)
        with pytest.raises(NotAuthorizedException):
            await auth.revoke_family(db, user, stranger, device.id, minted["family_id"], utc_now())
        assert await active(db, device, key, minted)
        await auth.revoke_family(db, user, holder, device.id, minted["family_id"], utc_now())
        await db.flush()
        assert not await active(db, device, key, minted)


# The route: both tokens are proven, and neither is ever written down.


@dataclass
class DesktopRoute:
    client: TestClient
    user: UUID
    device: object
    key: object
    portal: object

    def token(self, seconds=900, *, secret=None, **claims):
        payload = {
            "type": "access", "user_id": str(self.user), "client_id": DESKTOP_CLIENT_ID,
            "scope": "openid profile", **claims,
        }
        return create_signed_token(payload, secret or get_settings().secret_key, seconds)

    def run(self, work):
        async def session():
            async with self.client.app.state.make_session() as db:
                result = await work(db)
                await db.commit()
                return result

        return self.portal.call(session)

    def binding(self, token):
        claims = verify_signed_token(token, get_settings().secret_key)
        return f"desktop:{claims['jti']}:{claims['exp']}"

    def family(self, token):
        return self.run(lambda db: mint_for_client(
            db, self.user, self.device, self.key, self.binding(token)
        ))

    def renew(self, minted, token, **extra):
        headers = {"Authorization": f"Bearer {token}"} if token else {}
        body = {"family_id": minted["family_id"], "endpoint_epoch": "epoch-one", **extra}
        # Escaped here, because httpx refuses to send some text a hostile caller can.
        return self.client.post(
            f"/api/devices/{self.device.id}/http-credentials", content=json.dumps(body),
            headers={"Content-Type": "application/json", **headers},
        )

    def active(self, minted):
        return self.run(lambda db: active(db, self.device, self.key, minted))

    def bound_to(self, minted):
        return self.run(lambda db: stored_family(db, minted)).client_binding


@pytest.fixture()
def route(app_secret, monkeypatch):
    monkeypatch.setattr(
        BridgeHttpController, "dependencies",
        {"public_base_url": Provide(lambda: ISSUER, sync_to_thread=False)},
    )
    app = asgi_app(
        [BridgeHttpController], session_maker=in_memory_session_maker(),
        session_config=session_backend_config(),
    )
    with (
        TestClient(app=app, session_config=session_backend_config()) as client,
        client.portal() as portal,
    ):
        desktop = DesktopRoute(client, None, None, None, portal)
        desktop.user, desktop.device, desktop.key = desktop.run(registered)
        yield desktop


def test_both_request_shapes_are_served(route):
    old, new = route.token(60), route.token(900)
    minted = route.family(old)
    assert route.renew(minted, old).status_code == 201
    assert route.renew(minted, new).status_code == 401
    moved = route.renew(minted, new, previous_token=old)
    assert moved.status_code == 201, moved.text
    assert moved.json()["family_id"] == minted["family_id"]
    assert route.active(moved.json())
    assert route.renew(minted, new).status_code == 201
    assert route.renew(minted, new, unexpected="x").status_code == 400


def test_the_previous_token_must_be_this_accounts_own_live_desktop_token(route):
    old, new = route.token(60), route.token(900)
    minted = route.family(old)
    encoded, signature = old.split(".")
    refused = {
        "forged signature": route.token(60, secret="wrong-signing-secret-for-attack"),
        "tampered": f"{encoded}.{'B' if signature[0] == 'A' else 'A'}{signature[1:]}",
        "refresh token": route.token(60, type="refresh"),
        "another client": route.token(60, client_id="another-client"),
        "no openid scope": route.token(60, scope="email"),
        "expired": route.token(-1),
        "another account": route.token(60, user_id=str(uuid4())),
        "unusable id": route.token(60, jti="short"),
        "empty": "", "null": None, "number": 7, "list": [old], "object": {"token": old},
        "not a token": "not-a-token", "three parts": f"{old}.x",
        "unpaired surrogate": "\ud800.x", "non-ascii": "é.é",
    }
    for name, previous in refused.items():
        assert route.renew(minted, new, previous_token=previous).status_code == 401, name
        assert route.bound_to(minted) == route.binding(old), name
    assert route.renew(minted, new, previous_token=old).status_code == 201


def test_a_valid_token_of_another_account_cannot_hand_over_its_own_family(route):
    """The strongest case: a live token and a family that really are a pair, but
    belong to someone else."""
    theirs = route.token(60, user_id=str(uuid4()))
    minted = route.family(theirs)
    assert route.renew(minted, route.token(900), previous_token=theirs).status_code == 401
    assert route.bound_to(minted) == route.binding(theirs)


@pytest.mark.parametrize("claims", [
    {"type": "refresh"}, {"client_id": "another-client"}, {"scope": "email"},
])
def test_a_token_that_is_not_the_desktop_apps_own_cannot_hand_over_its_family(route, claims):
    """The family is bound to the offered token here, so only the token's own
    kind can refuse it."""
    old = route.token(60, **claims)
    minted = route.family(old)
    assert route.renew(minted, route.token(900), previous_token=old).status_code == 401
    assert route.bound_to(minted) == route.binding(old)


def test_a_revoked_previous_token_is_refused(route):
    old, new = route.token(60), route.token(900)
    minted = route.family(old)
    route.run(lambda db: revoke_token(db, route.binding(old)))
    assert route.renew(minted, new, previous_token=old).status_code == 401
    assert route.bound_to(minted) == route.binding(old)


def test_swapped_tokens_are_refused(route):
    old, new = route.token(60), route.token(900)
    minted = route.family(new)
    assert route.renew(minted, old, previous_token=new).status_code == 401
    assert route.bound_to(minted) == route.binding(new)


def test_a_browser_caller_cannot_use_a_desktop_token(route):
    route.user = authenticated_adapter_context(route.client)
    old = route.token(60)

    async def take_device(db):
        device = await db.merge(route.device)
        device.owner_user_id = route.user
        (await auth._endpoint(db, device.id)).user_id = route.user
        return device

    route.device = route.run(take_device)
    minted = route.family(old)
    assert route.renew(minted, None, previous_token=old).status_code == 401
    # A cookie wins over a bearer sent beside it, so that is a browser too.
    assert route.renew(minted, route.token(900), previous_token=old).status_code == 401
    assert route.bound_to(minted) == route.binding(old)


def test_logging_out_each_token_ends_the_session_before_and_after_a_move(route):
    def logout(token):
        answer = route.client.post(
            "/api/bridge-http/logout", json={}, headers={"Authorization": f"Bearer {token}"}
        )
        assert answer.status_code == 204

    old, new = route.token(60), route.token(900)
    before, after = route.family(old), route.family(old)
    moved = route.renew(after, new, previous_token=old).json()
    logout(old)
    assert not route.active(before)
    assert route.active(moved)
    assert route.renew(before, new, previous_token=old).status_code == 401
    logout(new)
    assert not route.active(moved)
    assert route.renew(after, new, previous_token=old).status_code == 401


def test_the_body_cap_holds_two_tokens_and_no_more(route):
    old, new = route.token(60, padding="p" * 2000), route.token(900)
    minted = route.family(old)
    assert route.renew(minted, new, previous_token="a" * 9000).status_code == 413
    assert route.renew(minted, new, previous_token=old).status_code == 201


def test_no_answer_or_log_line_contains_a_token(route, caplog):
    caplog.set_level(logging.DEBUG)
    old, new = route.token(60), route.token(900)
    forged = route.token(60, secret="wrong-signing-secret-for-attack")
    minted = route.family(old)
    answers = [
        route.renew(minted, new, previous_token=forged),
        route.renew(minted, new, previous_token=[old]),
        route.renew(minted, new, previous_token=old, unexpected=old),
        route.renew(minted, new, previous_token=old * 60),
        route.renew(minted, old, previous_token=new),
        route.renew(minted, new, previous_token=old),
        route.renew(minted, new, previous_token=old),
    ]
    assert [answer.status_code for answer in answers] == [401, 401, 400, 413, 401, 201, 201]
    written = caplog.text + "".join(answer.text + str(answer.headers) for answer in answers)
    for token in (old, new, forged):
        for part in token.split("."):
            assert part not in written


@pytest.mark.asyncio
async def test_a_move_near_expiry_keeps_the_exact_deadline(db):
    user, device, key = await registered(db)
    old, new = desktop_binding(2), desktop_binding(900)
    minted = await mint_for_client(db, user, device, key, old)
    deadline = datetime.fromtimestamp(int(old.rsplit(":", 1)[1]), timezone.utc)
    with pytest.raises(NotAuthorizedException):
        await auth.renew(
            db, user, new, device.id, minted["family_id"], "epoch-one", ISSUER, deadline,
            previous_binding=old,
        )
    moved = await auth.renew(
        db, user, new, device.id, minted["family_id"], "epoch-one", ISSUER,
        deadline - timedelta(seconds=1), previous_binding=old,
    )
    assert moved["family_id"] == minted["family_id"]
