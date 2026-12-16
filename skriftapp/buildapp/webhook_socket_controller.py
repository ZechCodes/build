"""``/api/devices/{device_id}/webhook-socket``: the bridge's outbound webhook socket.

The server opens with a one-use challenge naming its issuer. The bridge answers
within ``AUTH_TIMEOUT`` with a device proof (purpose ``webhook-socket``) carrying the
challenge nonce, signed with its paired identity key. The socket is then bound to
the device row it authenticated against (id, epoch and creation time) and served by
``DeliverySession``; anything else closes 4401.

On startup of an app serving the socket this module also starts the scheduled sweep and, on PostgreSQL, the
cross-replica wake listener. An app given a rotation secret also checks the stored fingerprint key every
minute, so the rotation does not wait on a webhook call. All of them stop on shutdown.
"""

from __future__ import annotations

import asyncio
import hmac
import json
import logging
import secrets
from contextlib import suppress
from uuid import UUID

from litestar import Controller, WebSocket, websocket
from litestar.di import Provide
from litestar.exceptions import NotAuthorizedException, WebSocketDisconnect
from skrift.hooks import APP_SHUTDOWN, APP_STARTUP, action

from buildapp import bridge_http_auth as auth
from buildapp.clock import utc_now
from buildapp.email_message import provide_public_base_url
from buildapp.webhook_queue import DeviceActor, WebhookQueue
from buildapp.webhook_queue_provider import (
    app_session_maker,
    open_existing_key,
    recheck_key_during_rotation,
    rotating,
    said_of,
    webhook_queue_for_app,
)
from buildapp.webhook_socket_session import ChannelClosed, DeliverySession
from buildapp.webhook_socket_wakeups import listen_for_deliveries, registry
from buildapp.webhook_sweep import run_sweeps, sweep_once

__all__ = ["PURPOSE", "WebhookSocketController", "start_background", "stop_background"]

logger = logging.getLogger(__name__)

PURPOSE = "webhook-socket"
AUTH_TIMEOUT = 10.0
MAX_INBOUND_BYTES = 32 * 1024
CLOSE_UNAUTHORIZED = 4401
CLOSE_TOO_BIG = 1009
CLOSE_TRY_AGAIN_LATER = 1013
SOCKET_PATH = "/api/devices/{device_id:uuid}/webhook-socket"


class SocketChannel:
    """A Litestar WebSocket as a session channel: JSON frames, bounded inbound size."""

    def __init__(self, socket: WebSocket) -> None:
        self._socket = socket
        self._sending = asyncio.Lock()

    async def send(self, frame: dict) -> None:
        async with self._sending:
            try:
                await self._socket.send_text(json.dumps(frame, separators=(",", ":")))
            except (WebSocketDisconnect, RuntimeError) as error:
                raise ChannelClosed() from error

    async def receive(self) -> object:
        try:
            data = await self._socket.receive_data(mode="text")
        except (WebSocketDisconnect, RuntimeError) as error:
            raise ChannelClosed() from error
        if len(data) > MAX_INBOUND_BYTES:
            await self.close(CLOSE_TOO_BIG)
            raise ChannelClosed()
        try:
            return json.loads(data)
        except ValueError:
            return None  # not an object: the session closes it as malformed

    async def close(self, code: int) -> None:
        with suppress(WebSocketDisconnect, RuntimeError):
            await self._socket.close(code=code)


async def authenticate(
    channel: SocketChannel, sessions, device_id: UUID, issuer: str
) -> DeviceActor | None:
    """Challenge, then verify the answer against the device's current row."""
    nonce = secrets.token_urlsafe(32)
    await channel.send({"type": "challenge", "nonce": nonce, "issuer": issuer})
    try:
        async with asyncio.timeout(AUTH_TIMEOUT):
            answer = await channel.receive()
    except TimeoutError:
        return None
    if not isinstance(answer, dict) or answer.get("type") != "auth":
        return None
    try:
        return await _verified_actor(
            sessions, device_id, answer.get("proof"), nonce, issuer
        )
    except NotAuthorizedException:
        return None


async def _verified_actor(
    sessions, device_id: UUID, proof, nonce: str, issuer: str
) -> DeviceActor:
    async with sessions.begin() as db:
        device = await auth.current_device(db, device_id)
        claims = auth.verify(proof, device, PURPOSE, issuer, utc_now())
        answered = claims.get("nonce")
        if not isinstance(answered, str) or not hmac.compare_digest(answered, nonce):
            auth.refuse()
        return DeviceActor(
            device.id,
            device.authorization_epoch,
            pairing_created_at=device.created_at,
        )


class WebhookSocketController(Controller):
    path = ""
    dependencies = {
        "public_base_url": Provide(provide_public_base_url, sync_to_thread=False)
    }

    @websocket(SOCKET_PATH)
    async def webhook_socket(
        self, socket: WebSocket, device_id: UUID, public_base_url: str
    ) -> None:
        await socket.accept()
        channel = SocketChannel(socket)
        try:
            actor = await authenticate(
                channel,
                app_session_maker(socket.app),
                device_id,
                public_base_url,
            )
            if actor is None:
                await channel.close(CLOSE_UNAUTHORIZED)
                return
            queue = await _queue(socket.app, channel)
            if queue is None:
                return
            with registry.subscribe(device_id) as wake:
                await DeliverySession(queue, actor, channel, wake=wake).run()
        except ChannelClosed:
            return


async def _queue(app, channel: SocketChannel) -> WebhookQueue | None:
    """The app's queue, or ``None`` after closing a socket it cannot serve yet."""
    try:
        return await webhook_queue_for_app(app)
    except Exception as error:  # noqa: BLE001 - whatever failed, the socket closes to try later and its text stays unsaid
        logger.error("webhook socket unavailable: %s", said_of(error))
        await channel.close(CLOSE_TRY_AGAIN_LATER)
        return None


# Background work for the life of the app


def _serves_socket(app) -> bool:
    """Skrift hooks are process-wide; only an app serving the socket runs its work."""
    return any(route.path == SOCKET_PATH for route in app.routes)


@action(APP_STARTUP)
async def start_background(app) -> None:
    if not _serves_socket(app):
        return
    await open_existing_key(app)
    sessions = app_session_maker(app)
    engine = sessions.kw["bind"]
    app.state.webhook_socket_tasks = [
        asyncio.create_task(
            run_sweeps(lambda: sweep_once(sessions, utc_now())),
            name="webhook-sweep",
        ),
        asyncio.create_task(listen_for_deliveries(engine), name="webhook-wakes"),
    ]
    if rotating(app):
        app.state.webhook_socket_tasks.append(
            asyncio.create_task(recheck_key_during_rotation(app), name="webhook-key-rotation")
        )


@action(APP_SHUTDOWN)
async def stop_background(app) -> None:
    tasks = getattr(app.state, "webhook_socket_tasks", [])
    for task in tasks:
        task.cancel()
    await asyncio.gather(*tasks, return_exceptions=True)
    app.state.webhook_socket_tasks = []
