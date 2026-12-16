"""The webhook socket route: who gets through the handshake, and what they get."""

import asyncio
import logging
import queue as queue_module
from datetime import timedelta
from uuid import UUID

import pytest
from litestar import Litestar
from litestar.di import Provide
from litestar.exceptions import WebSocketDisconnect
from litestar.testing import TestClient
from sqlalchemy import delete

from buildapp import bridge_http_auth as auth
from buildapp import webhook_queue_provider as provider
from buildapp import webhook_socket_controller as controller
from buildapp.db_test_support import (
    asgi_app,
    create_skrift_tables,
    engine_for,
    file_session_maker,
)
from buildapp.models import Device
from buildapp.clock import utc_now
from buildapp.test_bridge_http_auth import ISSUER, paired, signed
from buildapp.webhook_key_models import HostedWebhookKeyWrap
from buildapp.webhook_key_test_support import (
    APP_SECRET,
    OTHER_APP_SECRET,
    SYNTHETIC,
    FailingKeyStore,
    an_error_calls_it_unexpected,
    app_on,
    markers,
    quotes,
    replica,
    restart_with,
    type_name,
    unexpected_failures,
    versions,
    wraps,
)
from buildapp.webhook_models import HostedWebhookDelivery
from buildapp.webhook_queue import DELIVERY_TTL
from buildapp.webhook_queue_test_support import (
    APPS_BY_STATE_KEY,
    FakeClock,
    call,
    default_key_app,
    paired_device,
    queue_over,
    registration,
    seal,
)
from buildapp.webhook_socket_controller import PURPOSE, WebhookSocketController
from buildapp.webhook_socket_test_support import pinned

PATH = "/api/devices/{}/webhook-socket"


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setattr(
        WebhookSocketController,
        "dependencies",
        {"public_base_url": Provide(lambda: ISSUER, sync_to_thread=False)},
    )
    maker = file_session_maker(tmp_path / "app.db")
    app = asgi_app([WebhookSocketController], session_maker=maker)
    app.state.webhook_queue = queue_over(maker, FakeClock())
    with TestClient(app=app, raise_server_exceptions=False) as test_client:
        yield test_client


def run(client, coroutine_function, *args):
    async def call_it():
        async with client.app.state.make_session() as db:
            return await coroutine_function(db, *args)

    with client.portal() as portal:
        return portal.call(call_it)


def queue(client):
    return client.app.state.webhook_queue


def run_queue(client, method, *args):
    with client.portal() as portal:
        return portal.call(method, *args)


def device_with_pending_call(client):
    _user, device, key = run(client, paired)
    actor = run_queue(client, pinned, client.app.state.make_session, device.id)
    hook = run_queue(client, queue(client).register, actor, registration())
    credential = run_queue(client, queue(client).authenticate, hook.secret)
    receipt = run_queue(client, queue(client).accept, credential, call("a"), seal)
    return device, key, receipt


def close_code(socket) -> int | None:
    """The code the server closes with, skipping frames before it; None if it never does."""
    try:
        for _ in range(10):
            socket.receive_json(timeout=3)
    except WebSocketDisconnect as closed:
        return closed.code
    except queue_module.Empty:
        pass
    return None


def test_a_paired_device_answering_the_challenge_gets_its_calls(client):
    device, key, receipt = device_with_pending_call(client)
    with client.websocket_connect(PATH.format(device.id)) as socket:
        challenge = socket.receive_json()
        assert challenge["type"] == "challenge" and challenge["issuer"] == ISSUER
        assert len(challenge["nonce"]) >= 43
        socket.send_json(
            {
                "type": "auth",
                "proof": signed(key, device, PURPOSE, nonce=challenge["nonce"]),
            }
        )
        assert socket.receive_json()["type"] == "welcome"
        frame = socket.receive_json()
        assert (frame["type"], frame["delivery_id"]) == ("call", receipt.delivery_id)
        socket.send_json({"type": "stored", "delivery_id": receipt.delivery_id})
        assert socket.receive_json() == {
            "type": "stored_ack",
            "delivery_id": receipt.delivery_id,
            "result": "applied",
        }


def test_the_proof_purpose_and_audience_are_the_socket_route(client):
    _user, device, _key = run(client, paired)
    assert auth.TYPES[PURPOSE] == "build-http-webhook-socket+jwt"
    assert auth.audience(ISSUER, PURPOSE, str(device.id)) == ISSUER + PATH.format(
        device.id
    )


def wrong_nonce(key, device, nonce):
    return signed(key, device, PURPOSE, nonce=nonce[::-1])


def no_nonce(key, device, nonce):
    return signed(key, device, PURPOSE)


def other_purpose(key, device, nonce):
    return signed(key, device, "hosted-tunnel-claim", nonce=nonce)


def other_key(key, device, nonce):
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

    return signed(Ed25519PrivateKey.generate(), device, PURPOSE, nonce=nonce)


@pytest.mark.parametrize("bad_proof", [wrong_nonce, no_nonce, other_purpose, other_key])
def test_a_bad_proof_closes_4401_before_any_call(client, bad_proof):
    device, key, _ = device_with_pending_call(client)
    with client.websocket_connect(PATH.format(device.id)) as socket:
        nonce = socket.receive_json()["nonce"]
        socket.send_json({"type": "auth", "proof": bad_proof(key, device, nonce)})
        assert close_code(socket) == 4401


def test_a_proof_for_one_challenge_does_not_open_another(client):
    device, key, _ = device_with_pending_call(client)
    with client.websocket_connect(PATH.format(device.id)) as socket:
        first = socket.receive_json()["nonce"]
    with client.websocket_connect(PATH.format(device.id)) as socket:
        socket.receive_json()
        socket.send_json(
            {"type": "auth", "proof": signed(key, device, PURPOSE, nonce=first)}
        )
        assert close_code(socket) == 4401


def test_an_unapproved_device_closes_4401(client):
    device, key, _ = device_with_pending_call(client)

    async def unapprove(db, device_id):
        row = await db.get(Device, device_id)
        row.approved = False
        await db.commit()

    run(client, unapprove, device.id)
    with client.websocket_connect(PATH.format(device.id)) as socket:
        nonce = socket.receive_json()["nonce"]
        socket.send_json(
            {"type": "auth", "proof": signed(key, device, PURPOSE, nonce=nonce)}
        )
        assert close_code(socket) == 4401


def test_anything_but_auth_first_closes_4401(client):
    device, _key, _ = device_with_pending_call(client)
    with client.websocket_connect(PATH.format(device.id)) as socket:
        socket.receive_json()
        socket.send_json({"type": "stored", "delivery_id": "x"})
        assert close_code(socket) == 4401


def test_a_silent_bridge_is_dropped_after_the_auth_timeout(client, monkeypatch):
    monkeypatch.setattr(controller, "AUTH_TIMEOUT", 0.2)
    device, _key, _ = device_with_pending_call(client)
    with client.websocket_connect(PATH.format(device.id)) as socket:
        socket.receive_json()
        assert close_code(socket) == 4401


def test_an_oversized_frame_closes_1009(client):
    device, key, _ = device_with_pending_call(client)
    with client.websocket_connect(PATH.format(device.id)) as socket:
        nonce = socket.receive_json()["nonce"]
        socket.send_json(
            {"type": "auth", "proof": signed(key, device, PURPOSE, nonce=nonce)}
        )
        socket.receive_json()  # welcome
        socket.send_text("x" * (32 * 1024 + 1))
        assert close_code(socket) == 1009


def test_the_proof_must_be_fresh(client, monkeypatch):
    device, key, _ = device_with_pending_call(client)
    monkeypatch.setattr(controller, "utc_now", lambda: utc_now() + timedelta(minutes=5))
    with client.websocket_connect(PATH.format(device.id)) as socket:
        nonce = socket.receive_json()["nonce"]
        socket.send_json(
            {"type": "auth", "proof": signed(key, device, PURPOSE, nonce=nonce)}
        )
        assert close_code(socket) == 4401


@pytest.mark.asyncio
async def test_startup_runs_the_sweep_and_shutdown_stops_it(tmp_path, monkeypatch):
    swept = asyncio.Event()
    maker = file_session_maker(tmp_path / "app.db")

    async def sweep(sessions, _now):
        assert sessions is maker
        swept.set()

    monkeypatch.setattr(controller, "sweep_once", sweep)
    app = Litestar(route_handlers=[WebhookSocketController])
    app.state.session_maker_class = maker
    await controller.start_background(app)
    tasks = list(app.state.webhook_socket_tasks)
    try:
        await asyncio.wait_for(swept.wait(), 2)
    finally:
        await controller.stop_background(app)
        await engine_for(maker).dispose()
    assert all(task.done() for task in tasks)
    assert app.state.webhook_socket_tasks == []


def task_names(app) -> list[str]:
    return [task.get_name() for task in app.state.webhook_socket_tasks]


@pytest.mark.asyncio
async def test_startup_during_a_rotation_keeps_checking_the_key_and_shutdown_stops_it(
    tmp_path, monkeypatch, app_secret
):
    monkeypatch.setattr(provider, "ROTATION_CHECK_EVERY", 0.01, raising=False)
    maker = file_session_maker(tmp_path / "app.db")
    await create_skrift_tables(engine_for(maker))
    restart_with(monkeypatch, OTHER_APP_SECRET, rotation=APP_SECRET)
    app = Litestar(route_handlers=[WebhookSocketController])
    app.state.session_maker_class = maker
    await controller.start_background(app)  # before first use: its startup check finds no key
    tasks = list(app.state.webhook_socket_tasks)
    try:
        assert task_names(app) == ["webhook-sweep", "webhook-wakes", "webhook-key-rotation"]
        restart_with(monkeypatch, APP_SECRET)  # a replica still on the old secret makes the key
        await provider.webhook_queue_for_app(app_on(maker))
        async with asyncio.timeout(2):  # no webhook call reaches the started app
            while await versions(maker) != [1, 2]:
                await asyncio.sleep(0.01)
    finally:
        await controller.stop_background(app)
        await engine_for(maker).dispose()
    assert all(task.done() for task in tasks)


@pytest.mark.asyncio
async def test_startup_with_one_app_secret_schedules_no_key_check(tmp_path, app_secret):
    maker = file_session_maker(tmp_path / "app.db")
    await create_skrift_tables(engine_for(maker))
    app = Litestar(route_handlers=[WebhookSocketController])
    app.state.session_maker_class = maker
    await controller.start_background(app)
    try:
        assert task_names(app) == ["webhook-sweep", "webhook-wakes"]
        assert await markers(maker) == []
    finally:
        await controller.stop_background(app)
        await engine_for(maker).dispose()


def socket_app(app_over, maker):
    """The socket route alone, its maker under the state key ``app_over`` picks, its
    tables built on startup and no queue preset: the first call builds it."""

    async def create_tables(app):
        await create_skrift_tables(engine_for(maker))

    app = app_over(
        maker, route_handlers=[WebhookSocketController], on_startup=[create_tables]
    )
    app.state.make_session = maker  # the tests' own name for reading rows
    return app


def handshake_frame(client, device, key):
    """The first frame after answering the challenge for ``device``, or the close code."""
    answer = handshake(client, device, key)
    return answer.code if isinstance(answer, WebSocketDisconnect) else answer["type"]


def handshake(client, device, key):
    """The first frame after answering the challenge for ``device``, or the close itself."""
    with client.websocket_connect(PATH.format(device.id)) as socket:
        nonce = socket.receive_json()["nonce"]
        socket.send_json(
            {"type": "auth", "proof": signed(key, device, PURPOSE, nonce=nonce)}
        )
        try:
            return socket.receive_json(timeout=3)
        except WebSocketDisconnect as closed:
            return closed


@pytest.mark.parametrize("app_over", APPS_BY_STATE_KEY)
def test_first_socket_use_authenticates_and_queues_in_its_own_apps_database(
    tmp_path, monkeypatch, app_secret, app_over
):
    monkeypatch.setattr(
        WebhookSocketController,
        "dependencies",
        {"public_base_url": Provide(lambda: ISSUER, sync_to_thread=False)},
    )
    makers = [file_session_maker(tmp_path / f"{name}.db") for name in "ab"]
    apps = [socket_app(app_over, maker) for maker in makers]
    with TestClient(app=apps[0]) as first, TestClient(app=apps[1]) as second:
        _user, device, key = run(first, paired)
        actor = run_queue(first, pinned, makers[0], device.id)
        hook = run_queue(
            first, queue_over(makers[0], FakeClock()).register, actor, registration()
        )
        with first.websocket_connect(PATH.format(device.id)) as socket:
            nonce = socket.receive_json()["nonce"]
            socket.send_json(
                {"type": "auth", "proof": signed(key, device, PURPOSE, nonce=nonce)}
            )
            welcome = socket.receive_json()
        assert welcome["type"] == "welcome"
        assert [h["hook_id"] for h in welcome["hooks"]] == [str(hook.hook_id)]
        assert handshake_frame(second, device, key) == 4401


@pytest.fixture
def cold_client(tmp_path, monkeypatch, app_secret):
    """A replica that has opened no key yet. Started in setup: app startup
    reconfigures logging, which would drop caplog's handler inside the test body."""
    monkeypatch.setattr(
        WebhookSocketController,
        "dependencies",
        {"public_base_url": Provide(lambda: ISSUER, sync_to_thread=False)},
    )
    maker = file_session_maker(tmp_path / "app.db")
    with TestClient(app=socket_app(default_key_app, maker)) as test_client:
        yield test_client


async def lose_the_wrapped_key(db) -> None:
    await db.execute(delete(HostedWebhookKeyWrap))
    await db.commit()


def test_a_lost_key_closes_the_socket_to_try_later_and_is_never_replaced(
    cold_client, caplog
):
    maker = cold_client.app.state.make_session
    _user, device, device_key = run(cold_client, paired)
    key = run_queue(cold_client, replica(maker).key)
    run(cold_client, lose_the_wrapped_key)
    with caplog.at_level(logging.DEBUG):
        for _attempt in range(2):
            assert handshake_frame(cold_client, device, device_key) == 1013
    assert "its wrapped key is missing" in caplog.text
    assert not quotes(caplog.text, key, APP_SECRET)
    assert len(run_queue(cold_client, markers, maker)) == 1
    assert run_queue(cold_client, wraps, maker) == []


@pytest.mark.parametrize("failure", unexpected_failures(), ids=type_name)
def test_an_unexpected_failure_closes_the_socket_to_try_later_and_its_text_goes_nowhere(
    cold_client, caplog, failure
):
    maker = cold_client.app.state.make_session
    _user, device, device_key = run(cold_client, paired)
    cold_client.app.state.webhook_key_store = FailingKeyStore(failure)
    with caplog.at_level(logging.DEBUG):
        closed = handshake(cold_client, device, device_key)
    assert isinstance(closed, WebSocketDisconnect) and closed.code == 1013
    assert an_error_calls_it_unexpected(caplog.records, "webhook socket unavailable", failure)
    assert not quotes(caplog.text + f"{closed!r} {closed} {vars(closed)!r}", SYNTHETIC)
    assert run_queue(cold_client, markers, maker) == []


@pytest.mark.parametrize("app_over", APPS_BY_STATE_KEY)
@pytest.mark.asyncio
async def test_startup_expires_calls_in_each_apps_own_database_without_the_fingerprint_key(
    tmp_path, monkeypatch, app_over
):
    monkeypatch.delenv("SECRET_KEY", raising=False)  # nothing to open a key with
    makers = [file_session_maker(tmp_path / f"{name}.db") for name in "ab"]
    apps = [
        app_over(maker, route_handlers=[WebhookSocketController]) for maker in makers
    ]
    try:
        receipts = []
        for app, maker in zip(apps, makers):
            await create_skrift_tables(engine_for(maker))
            device = await paired_device(maker)
            clock = FakeClock(utc_now() - DELIVERY_TTL - timedelta(seconds=1))
            queue = queue_over(maker, clock)
            hook = await queue.register(device.actor, registration())
            credential = await queue.authenticate(hook.secret)
            receipts.append(await queue.accept(credential, call("overdue"), seal))
            await controller.start_background(app)
        for maker, receipt in zip(makers, receipts):
            async with asyncio.timeout(2):
                while True:
                    async with maker() as db:
                        delivery = await db.get(HostedWebhookDelivery, UUID(receipt.delivery_id))
                    if delivery.status == "expired":
                        break
                    await asyncio.sleep(0.01)
            assert delivery.closed_code == "retention_elapsed"
            assert delivery.envelope is None
    finally:
        for app, maker in zip(apps, makers):
            await controller.stop_background(app)
            await engine_for(maker).dispose()


@pytest.mark.asyncio
async def test_an_app_without_the_socket_route_starts_nothing():
    # Skrift hooks are process-wide: once this module is imported, every Skrift app
    # in the process runs them, including ones that never serve the socket.
    app = Litestar(route_handlers=[])
    await controller.start_background(app)
    assert getattr(app.state, "webhook_socket_tasks", []) == []
    await controller.stop_background(app)
