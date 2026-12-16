"""The device's webhook management API over HTTP: every request signed by the paired
identity key (``Authorization: Build-Device <jws>``) and bound to its method, path
and body; secrets shown once; rotate and delete retry-safe by operation id."""

import json
import logging
from types import SimpleNamespace
from uuid import uuid4

import pytest
import pytest_asyncio
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey
from litestar.di import Provide
from litestar.testing import AsyncTestClient
from sqlalchemy import delete, select

from buildapp.db_test_support import (
    asgi_app,
    create_skrift_tables,
    engine_for,
    in_memory_session_maker,
)
from buildapp.test_bridge_http_auth import ISSUER, signed
from buildapp.webhook_device_auth import PURPOSE, body_sha256
from buildapp.webhook_device_controller import Services, WebhookDeviceController, webhook_routes
from buildapp.webhook_hook_lifecycle import HookLifecycle
from buildapp.webhook_ingress_test_support import (
    recreate_signing_device,
    signing_device,
)
from buildapp.webhook_intake_controller import (
    INTAKE_PATH,
    TOKEN_HEADER,
    WebhookIntakeController,
)
from buildapp.webhook_intake import WebhookIntake
from buildapp.webhook_key_models import HostedWebhookKeyWrap
from buildapp.webhook_key_test_support import (
    APP_SECRET,
    SYNTHETIC,
    FailingKeyStore,
    an_error_calls_it_unexpected,
    markers,
    quotes,
    replica,
    type_name,
    unexpected_failures,
    wraps,
)
from buildapp.webhook_models import HostedWebhookHook
from buildapp.webhook_queue_test_support import APPS_BY_STATE_KEY, FakeClock, queue_over
from buildapp.webhook_recipient_keys import RecipientKeys

pytestmark = pytest.mark.asyncio

HOOK = {
    "registration_key": "reg-1",
    "project_id": "proj-1",
    "target_agent_id": "agent-1",
    "handler_revision": "rev-1",
    "label": "GitHub pushes",
}


class Bridge:
    """Signs requests as one paired device."""

    def __init__(self, client, device):
        self.client, self.device = client, device

    def root(self, device_id=None):
        return webhook_routes(device_id or self.device.device_id)

    async def call(
        self, method, tail, payload=None, *, device_id=None, sign_as=None, **claims
    ):
        path = self.root(device_id) + tail
        body = b"" if payload is None else json.dumps(payload).encode()
        signer = sign_as or self.device
        fields = {
            "htm": method,
            "htu": path,
            "body_sha256": body_sha256(body),
            **claims,
        }
        proof = signed(
            signer.identity, SimpleNamespace(id=signer.device_id), PURPOSE, **fields
        )
        return await self.client.request(
            method,
            path,
            content=body,
            headers={
                "authorization": f"Build-Device {proof}",
                "content-type": "application/json",
            },
        )

    def key_registration(self, version, recipient=None):
        registration = self.device.key_registration(version, recipient)
        return registration._asdict()


@pytest_asyncio.fixture
async def sessions():
    maker = in_memory_session_maker()
    await create_skrift_tables(engine_for(maker))
    return maker


@pytest_asyncio.fixture
async def clock():
    return FakeClock()


@pytest_asyncio.fixture
async def client(sessions, clock, monkeypatch):
    monkeypatch.setattr(
        WebhookDeviceController,
        "dependencies",
        {"public_base_url": Provide(lambda: ISSUER, sync_to_thread=False)},
    )
    app = asgi_app(
        [WebhookDeviceController, WebhookIntakeController], session_maker=sessions
    )
    queue = queue_over(sessions, clock)
    app.state.webhook_queue = queue
    app.state.webhook_intake = WebhookIntake(queue, wake=lambda _: None)
    app.state.webhook_recipient_keys = RecipientKeys(sessions, clock=clock)
    app.state.webhook_hook_lifecycle = HookLifecycle(sessions, clock=clock)
    async with AsyncTestClient(app=app) as client:
        yield client


@pytest_asyncio.fixture
async def bridge(client, sessions):
    return Bridge(client, await signing_device(sessions))


async def hook_rows(sessions):
    async with sessions() as db:
        return list(await db.scalars(select(HostedWebhookHook)))


# Authentication


async def test_an_unsigned_or_misbound_request_is_refused_before_any_change(
    bridge, sessions
):
    path = bridge.root() + "/hooks"
    unsigned = await bridge.client.post(path, content=json.dumps(HOOK))
    bearer = await bridge.client.post(
        path, content=json.dumps(HOOK), headers={"authorization": "Bearer x"}
    )
    other_body = await bridge.call(
        "POST", "/hooks", HOOK, body_sha256=body_sha256(b"{}")
    )
    other_path = await bridge.call(
        "POST", "/hooks", HOOK, htu=bridge.root() + "/recipient-keys"
    )
    for reply in (unsigned, bearer, other_body, other_path):
        assert reply.status_code == 401 and reply.json() == {
            "error": "device_proof_refused"
        }
        assert reply.headers["cache-control"] == "no-store"
    assert await hook_rows(sessions) == []


async def test_a_device_cannot_sign_for_another_device(bridge, sessions):
    other = await signing_device(sessions)
    reply = await bridge.call("POST", "/hooks", HOOK, device_id=other.device_id)
    assert reply.status_code == 401
    assert await hook_rows(sessions) == []


async def test_a_proof_is_spent_once(bridge, client):
    path = bridge.root() + "/hooks"
    proof = signed(
        bridge.device.identity,
        SimpleNamespace(id=bridge.device.device_id),
        PURPOSE,
        htm="GET",
        htu=path,
        body_sha256=body_sha256(b""),
    )
    headers = {"authorization": f"Build-Device {proof}"}
    assert (await client.get(path, headers=headers)).status_code == 200
    assert (await client.get(path, headers=headers)).status_code == 401


# Recipient keys


async def test_recipient_keys_register_list_and_withdraw(bridge):
    first = await bridge.call("POST", "/recipient-keys", bridge.key_registration(1))
    assert first.status_code == 200 and first.json()["state"] == "current"
    assert (
        await bridge.call("POST", "/recipient-keys", bridge.key_registration(2))
    ).status_code == 200
    listing = (await bridge.call("GET", "/recipient-keys")).json()
    assert listing["device_epoch"] == 0
    assert [(key["key_version"], key["state"]) for key in listing["keys"]] == [
        (2, "current"),
        (1, "superseded"),
    ]
    withdrawn = await bridge.call("POST", "/recipient-keys/2/withdraw", {})
    assert withdrawn.status_code == 200 and withdrawn.json()["state"] == "withdrawn"
    again = await bridge.call("POST", "/recipient-keys/2/withdraw", {})
    assert again.json() == withdrawn.json()


async def test_an_identical_key_registration_returns_its_receipt_and_a_changed_one_conflicts(
    bridge,
):
    registration = bridge.key_registration(1)
    first = await bridge.call("POST", "/recipient-keys", registration)
    assert (
        await bridge.call("POST", "/recipient-keys", registration)
    ).json() == first.json()
    changed = await bridge.call("POST", "/recipient-keys", bridge.key_registration(1))
    assert changed.status_code == 409 and changed.json() == {
        "error": "recipient_key_conflict"
    }


@pytest.mark.parametrize(
    ("payload", "error"),
    [
        ({"key_version": 1}, "invalid_request"),
        ([], "invalid_request"),
        (
            {
                "device_epoch": 0,
                "key_version": "1",
                "public_key": "x",
                "created_at_ms": 0,
                "signature": "x",
            },
            "invalid_key_registration",
        ),
    ],
)
async def test_a_malformed_key_registration_is_refused(bridge, payload, error):
    reply = await bridge.call("POST", "/recipient-keys", payload)
    assert reply.status_code == 400 and reply.json() == {"error": error}


async def test_a_key_signed_by_another_identity_is_refused(bridge, sessions):
    other = await signing_device(sessions)
    forged = other.key_registration(1)._asdict()
    reply = await bridge.call("POST", "/recipient-keys", forged)
    assert reply.status_code == 400 and reply.json() == {
        "error": "invalid_key_registration"
    }


async def test_withdrawing_an_unknown_version_conflicts(bridge):
    reply = await bridge.call("POST", "/recipient-keys/9/withdraw", {})
    assert reply.status_code == 409


# Hooks


async def test_registering_shows_the_secret_once(bridge, sessions):
    created = await bridge.call("POST", "/hooks", HOOK)
    assert created.status_code == 201
    receipt = created.json()
    assert receipt["created"] is True and receipt["secret"].startswith("bwh_")
    repeated = await bridge.call("POST", "/hooks", HOOK)
    assert repeated.status_code == 200
    assert repeated.json() == {
        "hook_id": receipt["hook_id"],
        "secret": None,
        "created": False,
    }
    conflict = await bridge.call(
        "POST", "/hooks", {**HOOK, "target_agent_id": "agent-2"}
    )
    assert conflict.status_code == 409 and conflict.json() == {
        "error": "registration_conflict"
    }
    [row] = await hook_rows(sessions)
    assert receipt["secret"] not in repr(row.__dict__)


async def test_hooks_list_with_backlog_and_credential_state(bridge):
    hook = (await bridge.call("POST", "/hooks", HOOK)).json()
    [summary] = (await bridge.call("GET", "/hooks")).json()["hooks"]
    assert summary["hook_id"] == hook["hook_id"] and summary["state"] == "active"
    assert summary["pending_count"] == 0 and summary["credential_version"] == 1
    assert isinstance(summary["created_at_ms"], int)
    assert "secret" not in summary


async def test_rotation_by_operation_id_never_shows_the_secret_twice(bridge, client):
    await bridge.call(
        "POST",
        "/recipient-keys",
        bridge.key_registration(1, X25519PrivateKey.generate()),
    )
    hook = (await bridge.call("POST", "/hooks", HOOK)).json()
    tail = f"/hooks/{hook['hook_id']}/rotate"
    rotated = await bridge.call(
        "POST", tail, {"mode": "immediate", "operation_id": "op-1"}
    )
    assert rotated.status_code == 200
    receipt = rotated.json()
    assert (
        receipt["secret"].startswith("bwh_")
        and receipt["replayed"] is False
        and receipt["key_version"] == 2
    )
    lost_reply = await bridge.call(
        "POST", tail, {"mode": "immediate", "operation_id": "op-1"}
    )
    assert lost_reply.json() == {**receipt, "secret": None, "replayed": True}
    reused = await bridge.call(
        "POST", tail, {"mode": "overlap", "operation_id": "op-1"}
    )
    assert reused.status_code == 409 and reused.json() == {
        "error": "operation_conflict"
    }
    old = await client.post(
        INTAKE_PATH, content=b"{}", headers={TOKEN_HEADER: hook["secret"]}
    )
    new = await client.post(
        INTAKE_PATH, content=b"{}", headers={TOKEN_HEADER: receipt["secret"]}
    )
    assert (old.status_code, new.status_code) == (401, 202)


async def test_an_unknown_rotation_mode_is_refused(bridge):
    hook = (await bridge.call("POST", "/hooks", HOOK)).json()
    reply = await bridge.call(
        "POST",
        f"/hooks/{hook['hook_id']}/rotate",
        {"mode": "later", "operation_id": "op-1"},
    )
    assert reply.status_code == 400


async def test_deletion_needs_the_current_open_count_and_repeats_its_first_result(
    bridge, client, sessions
):
    await bridge.call(
        "POST",
        "/recipient-keys",
        bridge.key_registration(1, X25519PrivateKey.generate()),
    )
    hook = (await bridge.call("POST", "/hooks", HOOK)).json()
    await client.post(
        INTAKE_PATH, content=b"{}", headers={TOKEN_HEADER: hook["secret"]}
    )
    tail = f"/hooks/{hook['hook_id']}/delete"
    changed = await bridge.call(
        "POST", tail, {"expected_pending": 0, "operation_id": "del-1"}
    )
    assert changed.status_code == 409 and changed.json() == {
        "error": "pending_changed",
        "pending": 1,
    }
    [row] = await hook_rows(sessions)
    assert row.deleted_at is None
    deleted = await bridge.call(
        "POST", tail, {"expected_pending": 1, "operation_id": "del-2"}
    )
    assert deleted.status_code == 200
    assert deleted.json()["cancelled"] == 1 and deleted.json()["replayed"] is False
    again = await bridge.call(
        "POST", tail, {"expected_pending": 1, "operation_id": "del-2"}
    )
    assert again.json() == {**deleted.json(), "replayed": True}
    fresh = await bridge.call(
        "POST", tail, {"expected_pending": 0, "operation_id": "del-3"}
    )
    assert fresh.status_code == 404 and fresh.json() == {"error": "hook_not_found"}


async def test_another_devices_hook_is_not_found(bridge, sessions):
    hook = (await bridge.call("POST", "/hooks", HOOK)).json()
    other = Bridge(bridge.client, await signing_device(sessions))
    reply = await other.call(
        "POST",
        f"/hooks/{hook['hook_id']}/rotate",
        {"mode": "immediate", "operation_id": "o"},
    )
    assert reply.status_code == 404
    malformed = await other.call(
        "POST", "/hooks/not-a-uuid/rotate", {"mode": "immediate", "operation_id": "o"}
    )
    assert malformed.status_code in (400, 404)


async def test_a_recreated_device_row_sees_none_of_the_old_rows_hooks(bridge, sessions):
    await bridge.call("POST", "/hooks", HOOK)
    recreated = Bridge(
        bridge.client, await recreate_signing_device(sessions, bridge.device)
    )
    assert (await recreated.call("GET", "/hooks")).json() == {"hooks": []}


async def test_an_oversized_management_body_is_refused(bridge):
    reply = await bridge.call("POST", "/hooks", {**HOOK, "label": "x" * 70_000})
    assert reply.status_code == 413


async def test_management_logs_carry_no_secret_or_proof(bridge, caplog):
    with caplog.at_level(logging.DEBUG):
        hook = (await bridge.call("POST", "/hooks", HOOK)).json()
        rotated = (
            await bridge.call(
                "POST",
                f"/hooks/{hook['hook_id']}/rotate",
                {"mode": "immediate", "operation_id": "op-1"},
            )
        ).json()
        await bridge.call("POST", "/hooks", {**HOOK, "label": "\x00"})
    for secret in (hook["secret"], rotated["secret"], "Build-Device"):
        assert secret not in caplog.text


def test_routes_live_under_the_signed_audience():
    device_id = uuid4()
    assert webhook_routes(device_id) == f"/api/devices/{device_id}/webhooks"


@pytest.mark.parametrize("app_over", APPS_BY_STATE_KEY)
async def test_management_services_use_their_own_apps_maker(app_secret, app_over):
    makers = [in_memory_session_maker(), in_memory_session_maker()]
    for maker in makers:
        await create_skrift_tables(engine_for(maker))
        services = Services(app_over(maker))
        assert services.keys._sessions is maker
        assert services.lifecycle._sessions is maker
        assert (await services.queue())._sessions is maker
        assert (await services.history())._sessions is maker  # both signed history routes


# A key that cannot be opened


@pytest_asyncio.fixture
async def cold_bridge(sessions, monkeypatch, app_secret):
    """A paired device over a replica that has opened no key yet. Started in setup:
    app startup reconfigures logging, which would drop caplog's handler if it ran
    inside the test body."""
    monkeypatch.setattr(
        WebhookDeviceController,
        "dependencies",
        {"public_base_url": Provide(lambda: ISSUER, sync_to_thread=False)},
    )
    app = asgi_app([WebhookDeviceController], session_maker=sessions)
    async with AsyncTestClient(app=app) as client:
        yield Bridge(client, await signing_device(sessions))


async def test_a_lost_key_refuses_hook_management_and_is_never_replaced(
    cold_bridge, sessions, caplog
):
    key = await replica(sessions).key()
    async with sessions.begin() as db:
        await db.execute(delete(HostedWebhookKeyWrap))
    with caplog.at_level(logging.DEBUG):
        for request in (("GET", "/hooks"), ("POST", "/hooks", HOOK)):
            reply = await cold_bridge.call(*request)
            assert reply.status_code == 503
            assert reply.json() == {"error": "webhooks_unavailable"}
    assert "its wrapped key is missing" in caplog.text
    assert not quotes(caplog.text, key, APP_SECRET)
    assert await hook_rows(sessions) == []
    assert len(await markers(sessions)) == 1 and await wraps(sessions) == []


async def test_a_lost_key_leaves_credential_rotation_and_deletion_working(
    cold_bridge, sessions
):
    """Only the routes that read or write the queue need the key. A hook's credential
    can still be rotated, and the hook deleted, while the key cannot be opened."""
    await cold_bridge.call(
        "POST",
        "/recipient-keys",
        cold_bridge.key_registration(1, X25519PrivateKey.generate()),
    )
    hook = (await cold_bridge.call("POST", "/hooks", HOOK)).json()
    async with sessions.begin() as db:
        await db.execute(delete(HostedWebhookKeyWrap))
    assert (await cold_bridge.call("GET", "/hooks")).status_code == 503
    tail = f"/hooks/{hook['hook_id']}"
    rotated = await cold_bridge.call(
        "POST", f"{tail}/rotate", {"mode": "immediate", "operation_id": "op-1"}
    )
    assert rotated.status_code == 200 and rotated.json()["key_version"] == 2
    deleted = await cold_bridge.call(
        "POST", f"{tail}/delete", {"expected_pending": 0, "operation_id": "del-1"}
    )
    assert deleted.status_code == 200 and deleted.json()["replayed"] is False
    [row] = await hook_rows(sessions)
    assert row.deleted_at is not None
    assert len(await markers(sessions)) == 1 and await wraps(sessions) == []


@pytest.mark.parametrize("failure", unexpected_failures(), ids=type_name)
async def test_an_unexpected_failure_refuses_hook_management_and_its_text_goes_nowhere(
    cold_bridge, sessions, caplog, failure
):
    cold_bridge.client.app.state.webhook_key_store = FailingKeyStore(failure)
    with caplog.at_level(logging.DEBUG):
        for request in (("GET", "/hooks"), ("POST", "/hooks", HOOK)):
            reply = await cold_bridge.call(*request)
            assert reply.status_code == 503
            assert reply.json() == {"error": "webhooks_unavailable"}
            assert not quotes(reply.text + str(reply.headers), SYNTHETIC)
    assert an_error_calls_it_unexpected(caplog.records, "webhook management unavailable", failure)
    assert not quotes(caplog.text, SYNTHETIC)
    assert await hook_rows(sessions) == [] and await markers(sessions) == []
