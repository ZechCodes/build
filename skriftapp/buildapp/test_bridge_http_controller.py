"""The production adapter carries the same authority rules as service calls."""

import hashlib
import secrets
from uuid import UUID

from litestar.testing import TestClient
from litestar.di import Provide
from sqlalchemy import select

from buildapp.bridge_http_controller import BridgeHttpController
from buildapp.db_test_support import (
    asgi_app,
    in_memory_session_maker,
    session_backend_config,
    sign_in_member,
)
from buildapp.models import BridgeHttpFamily, BridgeHttpClient
from buildapp.desktop_auth import BRIDGE_ACCOUNT_KEY, BRIDGE_BINDING_KEY
from buildapp.token_hash import token_hash
from buildapp.test_bridge_http_auth import ISSUER, ORIGIN, paired, signed


def authenticated_adapter_context(client):
    """A hand-assembled adapter unit's explicit completed-login precondition."""
    user = sign_in_member(client)
    binding = "browser:" + secrets.token_urlsafe(32)
    session = client.get_session_data()
    session.update({BRIDGE_ACCOUNT_KEY: str(user), BRIDGE_BINDING_KEY: binding})
    client.set_session_data(session)

    async def seed():
        async with client.app.state.make_session() as db:
            db.add(BridgeHttpClient(user_id=user, binding_hash=token_hash(binding)))
            await db.commit()

    with client.portal() as portal:
        portal.call(seed)
    return user


def test_routes_discover_renew_revoke_and_never_accept_client_authority(monkeypatch):
    monkeypatch.setattr(
        BridgeHttpController,
        "dependencies",
        {"public_base_url": Provide(lambda: ISSUER, sync_to_thread=False)},
    )
    app = asgi_app(
        [BridgeHttpController],
        session_maker=in_memory_session_maker(),
        session_config=session_backend_config(),
    )
    with TestClient(app=app, session_config=session_backend_config()) as client:
        user = authenticated_adapter_context(client)

        async def seed():
            async with app.state.make_session() as db:
                _, device, key = await paired(db)
                device.owner_user_id = user
                await db.commit()
                return device, key

        with client.portal() as portal:
            device, key = portal.call(seed)
        challenge = client.post(
            f"/api/devices/{device.id}/http-endpoint/challenge",
            json={"proof": signed(key, device, "registration-challenge")},
        )
        assert challenge.status_code == 201, challenge.text
        proof = signed(
            key,
            device,
            "registration",
            challenge_id=challenge.json()["challenge_id"],
            nonce=challenge.json()["nonce"],
            origin=ORIGIN,
            endpoint_epoch="one",
            previous_endpoint_epoch=None,
            enabled=True,
        )
        result = client.post(
            f"/api/devices/{device.id}/http-endpoint", json={"proof": proof}
        )
        assert result.status_code == 201, result.text
        pending = client.post(
            "/api/bridge-discovery/challenges", json={"origin": ORIGIN}
        )
        assert pending.status_code == 201, pending.text
        pending = pending.json()
        assert pending["account_id"] == str(user)
        assert (
            client.get(
                f"/api/bridge-discovery/challenges/{pending['challenge_id']}"
            ).json()
            == pending
        )
        proof = signed(
            key,
            device,
            "discovery",
            challenge_id=pending["challenge_id"],
            nonce=pending["nonce"],
            origin=ORIGIN,
            endpoint_epoch="one",
            issuer=ISSUER,
        )
        result = client.post(
            "/api/bridge-discovery/complete",
            json={"challenge_id": pending["challenge_id"], "proof": proof},
        )
        assert result.status_code == 201, result.text
        minted = result.json()
        request = {"family_id": minted["family_id"], "endpoint_epoch": "one"}
        refreshed = client.post(
            f"/api/devices/{device.id}/http-credentials", json=request
        )
        assert refreshed.status_code == 201, refreshed.text
        assert refreshed.json()["access_token"] != minted["access_token"]
        assertion = signed(
            key,
            device,
            "introspection",
            token_hash=hashlib.sha256(minted["access_token"].encode()).hexdigest(),
        )
        active = client.post(
            "/api/bridge-http/introspect",
            json={"token": minted["access_token"], "client_assertion": assertion},
        )
        assert active.status_code == 200, active.text
        assert active.json()["account_id"] == str(user)
        assert "access_token" not in active.json()
        assert (
            client.delete(
                f"/api/devices/{device.id}/http-credentials/{minted['family_id']}"
            ).status_code
            == 204
        )
        assert (
            client.post(
                f"/api/devices/{device.id}/http-credentials", json=request
            ).status_code
            == 401
        )
        saved = client.post(f"/api/devices/{device.id}/http-discovery", json={"origin": ORIGIN})
        assert saved.status_code == 201, saved.text
        assert saved.json()["device_id"] == str(device.id)
        proof = signed(
            key, device, "discovery",
            challenge_id=saved.json()["challenge_id"], nonce=saved.json()["nonce"],
            origin=ORIGIN, endpoint_epoch="one", issuer=ISSUER,
        )
        replacement = client.post(
            "/api/bridge-discovery/complete",
            json={"challenge_id": saved.json()["challenge_id"], "proof": proof},
        )
        assert replacement.status_code == 201, replacement.text
        assert replacement.json()["device_id"] == str(device.id)
        assert replacement.json()["family_id"] != minted["family_id"]

        async def read():
            async with app.state.make_session() as db:
                return (await db.scalars(select(BridgeHttpFamily))).all()

        with client.portal() as portal:
            families = portal.call(read)
        assert len(families) == 2
        assert sum(family.revoked_at is not None for family in families) == 1
        assert all(isinstance(family.user_id, UUID) for family in families)


def test_discovery_routes_require_membership_and_json_and_bound_body(monkeypatch):
    monkeypatch.setattr(
        BridgeHttpController,
        "dependencies",
        {"public_base_url": Provide(lambda: ISSUER, sync_to_thread=False)},
    )
    app = asgi_app(
        [BridgeHttpController],
        session_maker=in_memory_session_maker(),
        session_config=session_backend_config(),
    )
    with TestClient(app=app, session_config=session_backend_config()) as client:
        assert (
            client.post(
                "/api/bridge-discovery/challenges", json={"origin": ORIGIN}
            ).status_code
            == 401
        )
        authenticated_adapter_context(client)
        assert (
            client.post(
                "/api/bridge-discovery/challenges", json={"origin": "http://host"}
            ).status_code
            == 400
        )
        assert (
            client.post(
                "/api/bridge-discovery/challenges",
                json={"origin": ORIGIN, "account_id": "forged"},
            ).status_code
            == 400
        )
        assert (
            client.post(
                "/api/bridge-discovery/challenges",
                content='{"origin":"' + ORIGIN + '"}',
                headers={"Content-Type": "text/plain"},
            ).status_code
            == 400
        )
        assert client.post(
            "/api/bridge-discovery/challenges", json={"origin": "a" * 3000}
        ).status_code in (400, 413)


def test_named_listener_discovery_and_renewal_require_the_selected_option(monkeypatch):
    """An old client can use its legacy address, never someone else's new family."""
    from uuid import uuid4
    from buildapp.devices_controller import DevicesController

    monkeypatch.setattr(
        BridgeHttpController, "dependencies",
        {"public_base_url": Provide(lambda: ISSUER, sync_to_thread=False)},
    )
    app = asgi_app(
        [BridgeHttpController, DevicesController], session_maker=in_memory_session_maker(),
        session_config=session_backend_config(),
    )
    with TestClient(app=app, session_config=session_backend_config()) as client:
        user = authenticated_adapter_context(client)

        async def seed():
            async with app.state.make_session() as db:
                _, device, key = await paired(db)
                device.owner_user_id = user
                await db.commit()
                return device, key

        with client.portal() as portal:
            device, key = portal.call(seed)
        base = f"/api/devices/{device.id}"
        option = str(uuid4())
        challenge = client.post(
            f"{base}/http-endpoint/challenge", json={"proof": signed(key, device, "registration-challenge")},
        ).json()
        assert challenge["http_options"] is True
        proof = signed(
            key, device, "option-registration", option_id=option, termination="direct",
            challenge_id=challenge["challenge_id"], nonce=challenge["nonce"],
            origin=ORIGIN, endpoint_epoch="one", previous_endpoint_epoch=None, enabled=True,
        )
        registered = client.post(f"{base}/http-endpoint", json={"proof": proof})
        assert registered.json()["option_id"] == option
        rows = client.get("/api/devices").json()["devices"]
        assert len(rows) == 1 and rows[0]["transport"]["origin"] is None
        assert rows[0]["http_endpoints"] == [{
            "option_id": option, "origin": ORIGIN, "endpoint_epoch": "one",
            "termination": "direct", "enabled": True, "assignment_revision": None,
        }]
        selector = dict(origin=ORIGIN, endpoint_epoch="one", option_id=option,
                        pairing_generation=rows[0]["pairing_generation"])
        assert client.post(f"{base}/http-discovery", json={**selector, "pairing_generation": "stale"}).status_code == 401
        assert client.post(f"{base}/http-discovery", json={"origin": ORIGIN, "option_id": option}).status_code == 400
        pending = client.post(f"{base}/http-discovery", json=selector).json()
        assert selector.items() <= pending.items()
        assert client.get(pending["resume_url"].replace(
            "/app/?bridge_discovery=", "/api/bridge-discovery/challenges/"
        )).json() == pending
        proof = signed(
            key, device, "discovery", option_id=option,
            challenge_id=pending["challenge_id"], nonce=pending["nonce"],
            origin=ORIGIN, endpoint_epoch="one", issuer=ISSUER,
        )
        minted = client.post("/api/bridge-discovery/complete", json={
            "proof": proof, "challenge_id": pending["challenge_id"],
        }).json()
        assert minted["issuer"] == ISSUER and minted["option_id"] == option
        renewal = {"family_id": minted["family_id"], "endpoint_epoch": "one"}
        assert client.post(f"{base}/http-credentials", json=renewal).status_code == 401
        assert client.post(f"{base}/http-credentials", json={**renewal, "option_id": str(uuid4())}).status_code == 401
        result = client.post(f"{base}/http-credentials", json={**renewal, "option_id": option})
        assert result.json()["option_id"] == option


def test_setup_is_owner_only_and_device_spends_the_ticket_once(monkeypatch):
    from buildapp.device_transport import pairing_generation

    monkeypatch.setattr(
        BridgeHttpController, "dependencies",
        {"public_base_url": Provide(lambda: ISSUER, sync_to_thread=False)},
    )
    app = asgi_app(
        [BridgeHttpController], session_maker=in_memory_session_maker(),
        session_config=session_backend_config(),
    )
    with TestClient(app=app, session_config=session_backend_config()) as client:
        user = authenticated_adapter_context(client)

        async def seed():
            async with app.state.make_session() as db:
                _, device, key = await paired(db)
                device.owner_user_id = user
                await db.commit()
                return device, key

        with client.portal() as portal:
            device, key = portal.call(seed)
        path = f"/api/devices/{device.id}/connection-setup"
        data = {"pairing_generation": pairing_generation(device), "digest": "01" * 32}
        approval = client.post(path, json=data)
        assert approval.status_code == 201
        assert approval.headers["cache-control"] == "no-store"
        assert set(approval.json()) == {"challenge_id", "token"}
        assert client.post(path, json=dict(data, origin=ORIGIN)).status_code == 400
        proof = signed(
            key, device, "connection-setup", **approval.json(),
            generation=data["pairing_generation"], digest=data["digest"],
        )
        client.cookies.clear()
        assert client.post(path, json=data).status_code in (401, 403)
        assert client.post(path + "/consume", json={"proof": "invalid"}).status_code == 401
        result = client.post(path + "/consume", json={"proof": proof})
        assert result.status_code == 200 and result.json() == {"approved": True}
        assert client.post(path + "/consume", json={"proof": proof}).status_code == 401
