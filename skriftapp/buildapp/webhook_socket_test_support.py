"""A scripted bridge on the far end of a webhook socket session, and the pinned
actor a real handshake would hand the session."""

from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager

from buildapp.models import Device
from buildapp.webhook_queue import DeviceActor
from buildapp.webhook_socket_session import (
    ChannelClosed,
    DeliveryLimits,
    DeliverySession,
)

# Fast enough for a unit suite, slow enough that a loaded machine does not
# mistake scheduling delay for a missed resend.
FAST = DeliveryLimits(
    resend_after=0.4,
    retry_base=0.2,
    retry_cap=0.4,
    poll_every=0.5,
    in_flight=32,
    per_hook=8,
)
_CLOSED = object()


class ScriptedBridge:
    """The server-side channel of a session, driven from the test as the bridge."""

    def __init__(self) -> None:
        self._to_bridge: asyncio.Queue = asyncio.Queue()
        self._to_server: asyncio.Queue = asyncio.Queue()
        self.close_code: int | None = None

    # The channel the session uses.

    async def send(self, frame: dict) -> None:
        if self.close_code is not None:
            raise ChannelClosed()
        self._to_bridge.put_nowait(frame)

    async def receive(self) -> dict:
        frame = await self._to_server.get()
        if frame is _CLOSED:
            raise ChannelClosed()
        return frame

    async def close(self, code: int) -> None:
        if self.close_code is None:
            self.close_code = code
        self._to_server.put_nowait(_CLOSED)

    # The bridge's side.

    def reply(self, frame: dict) -> None:
        self._to_server.put_nowait(frame)

    def hang_up(self) -> None:
        self._to_server.put_nowait(_CLOSED)

    async def next(self, timeout: float = 2.0) -> dict:
        return await asyncio.wait_for(self._to_bridge.get(), timeout)

    async def next_of(self, kind: str, timeout: float = 2.0) -> dict:
        while True:
            frame = await self.next(timeout)
            if frame["type"] == kind:
                return frame

    async def calls(self, count: int, timeout: float = 2.0) -> list[dict]:
        return [await self.next_of("call", timeout) for _ in range(count)]

    async def silence(self, seconds: float) -> list[dict]:
        """Everything sent within ``seconds``, waiting the whole time."""
        await asyncio.sleep(seconds)
        frames = []
        while not self._to_bridge.empty():
            frames.append(self._to_bridge.get_nowait())
        return frames


async def pinned(sessions, device_id) -> DeviceActor:
    async with sessions() as db:
        row = await db.get(Device, device_id)
        return DeviceActor(
            row.id, row.authorization_epoch, pairing_created_at=row.created_at
        )


@asynccontextmanager
async def running_session(
    queue, actor, *, limits: DeliveryLimits = FAST, wake: asyncio.Event | None = None
):
    """A session over a scripted bridge, stopped (and its outcome surfaced) on exit."""
    bridge = ScriptedBridge()
    session = DeliverySession(
        queue, actor, bridge, wake=wake or asyncio.Event(), limits=limits
    )
    task = asyncio.create_task(session.run())
    try:
        yield bridge, task
    finally:
        if not task.done():
            bridge.hang_up()
        await asyncio.wait_for(task, 5)
