"""Hosted webhook intake over HTTP: the Build credential in a header, bounded bytes,
headers and rate, sealed to the device's current recipient key before anything is
stored, and 202 with a receipt only after the commit."""

import asyncio
import base64
import json
import logging
from datetime import timedelta
from uuid import UUID

import pytest
import pytest_asyncio
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey
from litestar import get
from litestar.testing import AsyncTestClient
from sqlalchemy import delete, func, select

from buildapp.db_test_support import asgi_app, create_skrift_tables, engine_for, file_session_maker, in_memory_session_maker
from buildapp.test_webhook_crypto import _decode_plaintext, _open
from buildapp.webhook_crypto import MAX_BODY_BYTES, epoch_milliseconds
from buildapp.webhook_ingress_test_support import repair_signing_device, signing_device
from buildapp.webhook_intake import DEFAULT_WAKE_TIMEOUT, HookRateLimit, WebhookIntake
from buildapp.webhook_intake_controller import INTAKE_PATH, TOKEN_HEADER, WebhookIntakeController
from buildapp.webhook_models import HostedWebhookDelivery
from buildapp.webhook_queue import WebhookQueue
from buildapp.webhook_fingerprint_key import KEY_FILE_ENV
from buildapp.webhook_key_models import HostedWebhookKeyWrap
from buildapp.webhook_key_test_support import (
    APP_SECRET,
    OTHER_APP_SECRET,
    SYNTHETIC,
    FailingKeyStore,
    an_error_calls_it_unexpected,
    markers,
    mount_key_file,
    quotes,
    replica,
    type_name,
    unexpected_failures,
    wraps,
)
from buildapp.webhook_queue_test_support import FINGERPRINT_KEY, FakeClock, registration
from buildapp.webhook_recipient_keys import RecipientKeys

pytestmark = pytest.mark.asyncio

BODY = b'{"action":"opened","note":"body-marker-7f3a"}'


class World:
    def __init__(self, sessions, clock):
        self.sessions, self.clock = sessions, clock
        self.queue = WebhookQueue(sessions, FINGERPRINT_KEY, clock=clock, max_pending_per_hook=3)
        self.keys = RecipientKeys(sessions, clock=clock)
        self.recipient = X25519PrivateKey.generate()
        self.wakes: list[UUID] = []
        self.wake_error: Exception | None = None

    async def wake(self, device_id):
        if self.wake_error is not None:
            raise self.wake_error
        self.wakes.append(device_id)

    def intake(self, **overrides):
        return WebhookIntake(self.queue, wake=self.wake, rate=overrides.get("rate", HookRateLimit(clock=self.clock)))

    async def pair(self):
        self.device = await signing_device(self.sessions)
        await self.keys.register(self.device.actor, self.device.key_registration(1, self.recipient))
        self.hook = await self.queue.register(self.device.actor, registration())
        return self


@pytest_asyncio.fixture
async def world():
    sessions = in_memory_session_maker()
    await create_skrift_tables(engine_for(sessions))
    return await World(sessions, FakeClock()).pair()


def app_for(world, intake=None):
    app = asgi_app([WebhookIntakeController, unrelated], session_maker=world.sessions)
    app.state.webhook_intake = intake or world.intake()
    return app


@get("/api/unrelated", sync_to_thread=False)
def unrelated() -> str:
    return "ok"


@pytest_asyncio.fixture
async def client(world):
    async with AsyncTestClient(app=app_for(world)) as client:
        yield client


def headers(world, **extra):
    return {TOKEN_HEADER: world.hook.secret, "content-type": "application/json", **extra}


async def post(client, world, body=BODY, **extra):
    return await client.post(INTAKE_PATH, content=body, headers=headers(world, **extra))


async def raw_post(client, raw_headers, body=BODY):
    """Straight to the ASGI app: the test transport joins repeated headers into one,
    which would hide exactly the repeats these cases send."""
    scope = {
        "type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": "POST", "scheme": "http",
        "path": INTAKE_PATH, "raw_path": INTAKE_PATH.encode(), "query_string": b"", "root_path": "",
        "headers": [(b"host", b"testserver"), (b"content-length", str(len(body)).encode()), *raw_headers],
        "client": ("127.0.0.1", 1), "server": ("testserver", 80),
    }
    messages = [{"type": "http.request", "body": body, "more_body": False}]
    sent = []

    async def receive():
        return messages.pop(0) if messages else {"type": "http.disconnect"}

    async def send(message):
        sent.append(message)

    await client.app(scope, receive, send)
    start = next(message for message in sent if message["type"] == "http.response.start")
    return start["status"], json.loads(b"".join(message.get("body", b"") for message in sent[1:]))


async def deliveries(world):
    async with world.sessions() as db:
        return list(await db.scalars(select(HostedWebhookDelivery)))


async def delivery_count(world):
    async with world.sessions() as db:
        return await db.scalar(select(func.count()).select_from(HostedWebhookDelivery))


# Acceptance


async def test_an_accepted_call_is_sealed_to_the_device_and_acknowledged_after_commit(client, world):
    reply = await post(client, world, **{
        "x-hub-signature-256": "sha256=abc", "x-github-event": "push", "x-github-delivery": "gh-1",
        "authorization": "Bearer elsewhere", "cookie": "session=elsewhere", "x-gitlab-token": "gl-secret",
    })
    assert reply.status_code == 202
    assert reply.headers["cache-control"] == "no-store"
    receipt = reply.json()
    assert set(receipt) == {"delivery_id", "received_at_ms", "duplicate"} and receipt["duplicate"] is False
    [row] = await deliveries(world)
    assert str(row.id) == receipt["delivery_id"] and row.key_version == 1
    assert BODY not in row.envelope
    forwarded, body = _decode_plaintext(_open(world.recipient, row.envelope))
    assert body == BODY
    assert dict(forwarded) == {
        "content-type": b"application/json", "x-hub-signature-256": b"sha256=abc",
        "x-github-event": b"push", "x-github-delivery": b"gh-1",
    }
    assert epoch_milliseconds(row.received_at) == receipt["received_at_ms"]
    assert world.wakes == [world.device.device_id]


async def test_signature_bytes_are_kept_exactly(client, world):
    body = b"\x00\xff raw bytes \r\n not json"
    assert (await post(client, world, body)).status_code == 202
    [row] = await deliveries(world)
    assert _decode_plaintext(_open(world.recipient, row.envelope))[1] == body


@pytest.mark.parametrize("sender_header", ["idempotency-key", "x-github-delivery", "webhook-id", "svix-id",
                                           "x-gitlab-event-uuid"])
async def test_a_sender_retry_returns_the_first_receipt(client, world, sender_header):
    first = (await post(client, world, **{sender_header: "delivery-1"})).json()
    world.clock.advance(timedelta(seconds=30))
    again = await post(client, world, **{sender_header: "delivery-1"})
    assert again.status_code == 202
    assert again.json() == {**first, "duplicate": True}
    assert await delivery_count(world) == 1 and world.wakes == [world.device.device_id]


async def test_a_sender_key_reused_for_another_body_conflicts(client, world):
    await post(client, world, **{"idempotency-key": "k-1"})
    reply = await post(client, world, b"other", **{"idempotency-key": "k-1"})
    assert reply.status_code == 409 and reply.json() == {"error": "idempotency_conflict"}
    assert await delivery_count(world) == 1


async def test_calls_without_a_sender_key_are_each_stored(client, world):
    for _ in range(2):
        assert (await post(client, world)).status_code == 202
    assert await delivery_count(world) == 2


# Credentials


async def test_a_missing_wrong_or_url_borne_credential_is_refused(client, world):
    no_token = await client.post(INTAKE_PATH, content=BODY)
    wrong = await client.post(INTAKE_PATH, content=BODY, headers={TOKEN_HEADER: "bwh_" + "x" * 43})
    in_url = await client.post(f"{INTAKE_PATH}?token={world.hook.secret}", content=BODY)
    bearer = await client.post(INTAKE_PATH, content=BODY, headers={"authorization": f"Bearer {world.hook.secret}"})
    for reply in (no_token, wrong, in_url, bearer):
        assert reply.status_code == 401 and reply.json() == {"error": "not_accepting"}
    assert await delivery_count(world) == 0


async def test_a_rotated_credential_stops_and_the_new_one_works(client, world):
    rotation = await world.queue.rotate(world.device.actor, world.hook.hook_id, None)
    assert (await post(client, world)).status_code == 401
    reply = await client.post(INTAKE_PATH, content=BODY, headers={TOKEN_HEADER: rotation.secret})
    assert reply.status_code == 202


async def test_an_overlapping_credential_expires_at_the_end_of_its_window(client, world):
    await world.queue.rotate(world.device.actor, world.hook.hook_id, timedelta(minutes=15))
    assert (await post(client, world)).status_code == 202
    world.clock.advance(timedelta(minutes=15))
    assert (await post(client, world)).status_code == 401


async def test_a_deleted_hook_refuses_calls(client, world):
    await world.queue.delete(world.device.actor, world.hook.hook_id)
    assert (await post(client, world)).status_code == 401
    assert await delivery_count(world) == 0


# Bounds before acceptance


async def test_a_body_over_one_mebibyte_is_refused_and_one_at_the_limit_is_accepted(client, world):
    over = await post(client, world, b"x" * (MAX_BODY_BYTES + 1))
    assert over.status_code == 413 and over.json() == {"error": "request_too_large"}
    assert await delivery_count(world) == 0
    assert (await post(client, world, b"x" * MAX_BODY_BYTES)).status_code == 202


@pytest.mark.parametrize("raw_headers", [
    [(b"x-hub-signature-256", b"sha256=a"), (b"X-Hub-Signature-256", b"sha256=b")],
    [(b"idempotency-key", b"a"), (b"Idempotency-Key", b"b")],
    [(b"x-github-delivery", b"\x01control")],
    [(b"stripe-signature", b"t=1," + b"v" * 1030)],
    [(b"idempotency-key", b"k" * 257)],
    [(b"idempotency-key", "ключ".encode())],
])
async def test_unrepresentable_or_repeated_headers_are_refused_intact(client, world, raw_headers):
    token = [(TOKEN_HEADER.encode(), world.hook.secret.encode())]
    assert await raw_post(client, token + raw_headers) == (400, {"error": "invalid_headers"})
    assert await delivery_count(world) == 0 and world.wakes == []


async def test_the_raw_path_accepts_a_well_formed_call(client, world):
    token = (TOKEN_HEADER.encode(), world.hook.secret.encode())
    status, receipt = await raw_post(client, [token, (b"x-hub-signature-256", b"sha256=a")])
    assert status == 202 and receipt["duplicate"] is False


async def test_a_repeated_credential_header_is_refused(client, world):
    token = (TOKEN_HEADER.encode(), world.hook.secret.encode())
    assert await raw_post(client, [token, token]) == (400, {"error": "invalid_headers"})
    assert await delivery_count(world) == 0


async def test_a_full_backlog_refuses_with_retry_after_and_evicts_nothing(client, world):
    for _ in range(3):
        assert (await post(client, world)).status_code == 202
    full = await post(client, world)
    assert full.status_code == 503 and full.json() == {"error": "queue_full"}
    assert int(full.headers["retry-after"]) > 0
    assert await delivery_count(world) == 3


async def test_a_hook_over_its_rate_is_refused_until_the_window_turns(world):
    intake = world.intake(rate=HookRateLimit(limit=2, window=timedelta(minutes=1), clock=world.clock))
    async with AsyncTestClient(app=app_for(world, intake)) as client:
        assert [(await post(client, world)).status_code for _ in range(3)] == [202, 202, 429]
        limited = await post(client, world)
        assert limited.json() == {"error": "rate_limited"} and int(limited.headers["retry-after"]) > 0
        world.clock.advance(timedelta(minutes=1))
        assert (await post(client, world)).status_code == 202
        assert await delivery_count(world) == 3


async def test_the_rate_table_stays_bounded():
    clock = FakeClock()
    rate = HookRateLimit(limit=1, window=timedelta(minutes=1), clock=clock, max_tracked=4)
    for n in range(10):
        rate.take(f"hook-{n}")
    assert rate.tracked <= 4


# Recipient keys


async def test_with_no_current_recipient_key_intake_refuses_before_acceptance(client, world):
    await world.keys.withdraw(world.device.actor, 1)
    reply = await post(client, world, **{"idempotency-key": "k-1"})
    assert reply.status_code == 503 and reply.json() == {"error": "device_key_unavailable"}
    assert await delivery_count(world) == 0 and world.wakes == []


async def test_withdrawal_keeps_the_outcome_of_calls_already_accepted(client, world):
    first = (await post(client, world, **{"idempotency-key": "k-1"})).json()
    await world.keys.withdraw(world.device.actor, 1)
    again = await post(client, world, **{"idempotency-key": "k-1"})
    assert again.status_code == 202 and again.json() == {**first, "duplicate": True}


async def test_a_replaced_key_seals_new_calls_only(client, world):
    await post(client, world)
    replacement = X25519PrivateKey.generate()
    await world.keys.register(world.device.actor, world.device.key_registration(2, replacement))
    await post(client, world)
    first, second = sorted(await deliveries(world), key=lambda row: row.received_at)
    assert (first.key_version, second.key_version) == (1, 2)
    assert _decode_plaintext(_open(replacement, second.envelope))[1] == BODY


async def test_a_pairing_change_between_authentication_and_acceptance_queues_nothing(world):
    original = world.queue.authenticate

    async def authenticate_then_repair(secret):
        credential = await original(secret)
        await repair_signing_device(world.sessions, world.device)
        return credential

    world.queue.authenticate = authenticate_then_repair
    async with AsyncTestClient(app=app_for(world)) as client:
        reply = await post(client, world)
        assert reply.status_code == 401
        assert await delivery_count(world) == 0 and world.wakes == []


async def test_a_withdrawal_between_authentication_and_acceptance_queues_nothing(world):
    original = world.queue.authenticate

    async def authenticate_then_withdraw(secret):
        credential = await original(secret)
        await world.keys.withdraw(world.device.actor, 1)
        return credential

    world.queue.authenticate = authenticate_then_withdraw
    async with AsyncTestClient(app=app_for(world)) as client:
        assert (await post(client, world)).status_code == 503
        assert await delivery_count(world) == 0


# After the commit


async def test_a_failing_wake_still_returns_the_committed_receipt(client, world):
    world.wake_error = RuntimeError("socket hub down")
    first = await post(client, world, **{"idempotency-key": "k-1"})
    assert first.status_code == 202
    world.wake_error = None
    again = await post(client, world, **{"idempotency-key": "k-1"})
    assert again.json() == {**first.json(), "duplicate": True}
    assert await delivery_count(world) == 1


async def test_a_stalled_wake_is_abandoned_without_holding_the_receipt(world):
    abandoned = asyncio.Event()

    async def stalled(_device_id):
        try:
            await asyncio.Event().wait()
        finally:
            abandoned.set()

    intake = WebhookIntake(world.queue, wake=stalled, wake_timeout=0.05)
    receiving = intake.receive(world.hook.secret, BODY, [("idempotency-key", b"k-1")])
    receipt = await asyncio.wait_for(receiving, 5)
    assert receipt.duplicate is False and abandoned.is_set()
    assert await delivery_count(world) == 1


def test_the_default_wake_bound_is_short():
    assert 0 < DEFAULT_WAKE_TIMEOUT <= 2


async def test_without_a_wake_module_the_receipt_is_unchanged(world, monkeypatch):
    import sys

    monkeypatch.setitem(sys.modules, "buildapp.webhook_socket_wakeups", None)
    async with AsyncTestClient(app=app_for(world, WebhookIntake(world.queue))) as client:
        assert (await post(client, world)).status_code == 202


# The app's own key, and replicas


def key_file(tmp_path, raw=FINGERPRINT_KEY):
    path = tmp_path / "fingerprint.key"
    path.write_bytes(base64.b64encode(raw))
    return path


def replica_over(sessions):
    """An app process with no queue preset: its first call builds one on the app's key."""
    return asgi_app([WebhookIntakeController, unrelated], session_maker=sessions)


async def test_first_use_needs_no_mounted_key_and_every_replica_agrees(tmp_path, monkeypatch, app_secret):
    monkeypatch.delenv(KEY_FILE_ENV, raising=False)
    sessions = file_session_maker(tmp_path / "shared.db")
    await create_skrift_tables(engine_for(sessions))
    world = await World(sessions, FakeClock()).pair()
    replies = []
    for app in (replica_over(sessions), replica_over(file_session_maker(tmp_path / "shared.db"))):
        async with AsyncTestClient(app=app) as client:
            replies.append(await post(client, world, **{"idempotency-key": "first-use"}))
    first, again = replies
    assert first.status_code == 202 and first.json()["duplicate"] is False
    assert again.status_code == 202 and again.json() == {**first.json(), "duplicate": True}
    assert await delivery_count(world) == 1 and len(await markers(sessions)) == 1


@pytest_asyncio.fixture
async def cold_client(world, monkeypatch, app_secret):
    """A replica that has opened no key yet. Started in setup: app startup reconfigures
    logging, which would drop caplog's handler if it ran inside the test body."""
    monkeypatch.delenv(KEY_FILE_ENV, raising=False)
    async with AsyncTestClient(app=replica_over(world.sessions)) as client:
        yield client


async def test_a_lost_key_closes_intake_only_and_is_never_replaced(cold_client, world, caplog):
    key = await replica(world.sessions).key()
    async with world.sessions.begin() as db:
        await db.execute(delete(HostedWebhookKeyWrap))
    with caplog.at_level(logging.DEBUG):
        for _attempt in range(2):
            reply = await post(cold_client, world)
            assert reply.status_code == 503 and reply.json() == {"error": "intake_unavailable"}
        assert (await cold_client.get("/api/unrelated")).status_code == 200
    assert "its wrapped key is missing" in caplog.text
    assert not quotes(caplog.text, key, APP_SECRET) and world.hook.secret not in caplog.text
    assert await delivery_count(world) == 0
    assert len(await markers(world.sessions)) == 1 and await wraps(world.sessions) == []


@pytest.mark.parametrize("failure", unexpected_failures(), ids=type_name)
async def test_an_unexpected_failure_closes_intake_only_and_its_text_goes_nowhere(cold_client, world, caplog, failure):
    cold_client.app.state.webhook_key_store = FailingKeyStore(failure)
    with caplog.at_level(logging.DEBUG):
        reply = await post(cold_client, world)
        assert (await cold_client.get("/api/unrelated")).status_code == 200
    assert reply.status_code == 503 and reply.json() == {"error": "intake_unavailable"}
    assert an_error_calls_it_unexpected(caplog.records, "webhook intake unavailable", failure)
    assert not quotes(caplog.text + reply.text + str(reply.headers), SYNTHETIC)
    assert await delivery_count(world) == 0 and await markers(world.sessions) == []


async def test_an_app_secret_unlike_the_restored_rows_closes_intake_and_makes_no_key(cold_client, world, caplog):
    key = await replica(world.sessions, OTHER_APP_SECRET).key()  # rows from another deployment's secret
    with caplog.at_level(logging.DEBUG):
        reply = await post(cold_client, world)
    assert reply.status_code == 503 and reply.json() == {"error": "intake_unavailable"}
    assert "does not match" in caplog.text
    assert not quotes(caplog.text, key, APP_SECRET, OTHER_APP_SECRET)
    assert await delivery_count(world) == 0 and len(await wraps(world.sessions)) == 1


async def test_an_invalid_mounted_key_closes_intake_only_and_makes_no_key(cold_client, world, monkeypatch, tmp_path, caplog):
    mount_key_file(monkeypatch, tmp_path, base64.b64encode(b"short"))
    with caplog.at_level(logging.DEBUG):
        reply = await post(cold_client, world)
        assert (await cold_client.get("/api/unrelated")).status_code == 200
    assert reply.status_code == 503 and reply.json() == {"error": "intake_unavailable"}
    assert KEY_FILE_ENV in caplog.text
    assert str(tmp_path) not in caplog.text and world.hook.secret not in caplog.text
    assert await delivery_count(world) == 0 and await markers(world.sessions) == []


async def test_intake_adopts_a_key_projected_without_a_restart_and_then_needs_no_mount(
    cold_client, world, monkeypatch, tmp_path,
):
    async def send():
        return await post(cold_client, world, **{"idempotency-key": "projection"})

    async def assert_unavailable():
        reply = await send()
        assert reply.status_code == 503 and reply.json() == {"error": "intake_unavailable"}
        assert await delivery_count(world) == 0

    def project(name, contents):
        # The visible file stays linked through ..data while kubelet swaps generations.
        generation = tmp_path / name
        generation.mkdir()
        (generation / "fingerprint-key").write_bytes(contents)
        pending = tmp_path / "..data_tmp"
        pending.symlink_to(name, target_is_directory=True)
        pending.replace(tmp_path / "..data")

    monkeypatch.setenv(KEY_FILE_ENV, str(tmp_path / "fingerprint-key"))
    (tmp_path / "fingerprint-key").symlink_to("..data/fingerprint-key")
    encoded = base64.b64encode(FINGERPRINT_KEY)
    project("truncated", encoded[:-4])
    await assert_unavailable()
    project("empty", b"")
    await assert_unavailable()
    project("valid", encoded)
    first = await send()
    assert first.status_code == 202 and first.json()["duplicate"] is False
    [marker] = await markers(world.sessions)
    assert marker.source == "adopted"
    monkeypatch.delenv(KEY_FILE_ENV)  # the mount is removed in a later change
    async with AsyncTestClient(app=replica_over(world.sessions)) as restarted:
        for client in (cold_client, restarted):
            retry = await post(client, world, **{"idempotency-key": "projection"})
            assert retry.status_code == 202 and retry.json() == {**first.json(), "duplicate": True}
        assert await delivery_count(world) == 1  # before the restarted app disposes the engine


async def test_a_mounted_key_unlike_the_stored_key_closes_intake_until_they_agree(
    cold_client, world, monkeypatch, tmp_path, caplog,
):
    first = await post(cold_client, world, **{"idempotency-key": "before"})
    assert first.status_code == 202
    key = await replica(world.sessions).key()
    path = mount_key_file(monkeypatch, tmp_path)
    with caplog.at_level(logging.DEBUG):
        for _attempt in range(2):
            reply = await post(cold_client, world, **{"idempotency-key": "before"})
            assert reply.status_code == 503 and reply.json() == {"error": "intake_unavailable"}
    assert "differ" in caplog.text and not quotes(caplog.text, key, FINGERPRINT_KEY, APP_SECRET)
    assert len(await wraps(world.sessions)) == 1 and await delivery_count(world) == 1
    path.unlink()
    retry = await post(cold_client, world, **{"idempotency-key": "before"})
    assert retry.status_code == 202 and retry.json() == {**first.json(), "duplicate": True}


async def test_a_retry_through_another_replica_after_rotation_is_still_a_duplicate(tmp_path, monkeypatch, app_secret):
    sessions = file_session_maker(tmp_path / "shared.db")
    await create_skrift_tables(engine_for(sessions))
    world = await World(sessions, FakeClock()).pair()
    monkeypatch.setenv(KEY_FILE_ENV, str(key_file(tmp_path, bytes(range(100, 132)))))
    replica_a = asgi_app([WebhookIntakeController], session_maker=sessions)
    replica_b = asgi_app([WebhookIntakeController], session_maker=file_session_maker(tmp_path / "shared.db"))
    async with AsyncTestClient(app=replica_a) as client:
        first = (await post(client, world, **{"x-github-delivery": "gh-7"})).json()
    rotation = await world.queue.rotate(world.device.actor, world.hook.hook_id, None)
    async with AsyncTestClient(app=replica_b) as client:
        again = await client.post(INTAKE_PATH, content=BODY,
                                  headers={TOKEN_HEADER: rotation.secret, "x-github-delivery": "gh-7"})
    assert again.status_code == 202 and again.json() == {**first, "duplicate": True}
    assert await delivery_count(world) == 1


async def test_a_dedupe_record_outlives_its_payload_for_the_retention_window(client, world):
    first = (await post(client, world, **{"idempotency-key": "k-1"})).json()
    world.clock.advance(timedelta(days=8))
    await world.queue.sweep()
    [row] = await deliveries(world)
    assert row.status == "expired" and row.envelope is None
    again = await post(client, world, **{"idempotency-key": "k-1"})
    assert again.json() == {**first, "duplicate": True}


# Logs


async def test_logs_never_carry_the_credential_body_or_header_values(client, world, caplog):
    world.wake_error = RuntimeError("wake failed for " + world.hook.secret)
    with caplog.at_level(logging.DEBUG):
        await post(client, world, **{"x-hub-signature-256": "sha256=sig-marker-91", "idempotency-key": "idem-marker"})
        await post(client, world, b"other", **{"idempotency-key": "idem-marker"})
        await client.post(INTAKE_PATH, content=BODY, headers={TOKEN_HEADER: "bwh_wrong-marker"})
        await post(client, world, b"x" * (MAX_BODY_BYTES + 1))
    planted = ("body-marker-7f3a", "sig-marker-91", "idem-marker", "bwh_wrong-marker")
    for marker in (*planted, world.hook.secret):
        assert marker not in caplog.text
    assert "wake" in caplog.text
