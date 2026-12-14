"""One authenticated bridge's webhook socket: stream its pending calls, record its
receipts and outcomes, and stop when its pairing is replaced.

The session runs after the handshake (``webhook_socket_controller``) over any
channel with ``send(dict)``, ``receive() -> dict`` and ``close(code)``. It sends a
``welcome`` naming the pairing's live hooks, then runs two loops:

- the sender makes a pass on connect, on every wake (a call committed for this
  device, or a receipt that freed room) and at least every ``poll_every``. A pass
  re-reads the hooks (announcing a change before any further call), resends calls
  silent past ``resend_after`` and sends what the window allows from up to
  ``max_pages`` recovery pages, continuing from where the last pass stopped;
- the reader records ``stored`` receipts and ``outcome`` reports, answering each
  only after the queue has committed it, and turns a ``nack`` into a backoff.

A refused acknowledgement is checked against the pinned pairing: if it was replaced
the socket closes 4409 without answering, so the bridge never takes an old
pairing's refusal for its own. See ``planning/v2/Webhook Socket Protocol.md``.
"""

from __future__ import annotations

import asyncio
import base64
import logging
from collections.abc import Awaitable, Callable
from datetime import datetime, timedelta, timezone
from typing import Protocol

from sqlalchemy.exc import SQLAlchemyError

from buildapp.webhook_queue import (
    AckResult,
    DeviceActor,
    FinalOutcome,
    HookNotFound,
    WebhookQueue,
)
from buildapp.webhook_queue_views import HookSummary, RecoveredDelivery
from buildapp.webhook_socket_window import DeliveryLimits, DeliveryWindow

__all__ = [
    "CLOSE_MALFORMED",
    "CLOSE_PAIRING_REPLACED",
    "Channel",
    "ChannelClosed",
    "DeliveryLimits",
    "DeliverySession",
]

logger = logging.getLogger(__name__)

CLOSE_MALFORMED = 4400
CLOSE_PAIRING_REPLACED = 4409
MAX_DELIVERY_ID = 128
NACK_REASONS = frozenset({"conflict", "storage", "invalid"})
_EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)
_MILLISECOND = timedelta(milliseconds=1)


class ChannelClosed(Exception):
    """The bridge hung up."""


class Channel(Protocol):
    async def send(self, frame: dict) -> None: ...
    async def receive(self) -> dict: ...
    async def close(self, code: int) -> None: ...


class _Stop(Exception):
    def __init__(self, code: int) -> None:
        super().__init__(code)
        self.code = code


def _hook_frame(hook: HookSummary) -> dict:
    return {
        "hook_id": hook.hook_id,
        "project_id": hook.project_id,
        "target_agent_id": hook.target_agent_id,
        "handler_revision": hook.handler_revision,
    }


def _call_frame(delivery: RecoveredDelivery) -> dict:
    return {
        "type": "call",
        "delivery_id": delivery.delivery_id,
        "hook_id": delivery.hook_id,
        "project_id": delivery.project_id,
        "target_agent_id": delivery.target_agent_id,
        "handler_revision": delivery.handler_revision,
        "device_epoch": delivery.device_epoch,
        "key_version": delivery.key_version,
        "received_at_ms": (delivery.received_at - _EPOCH) // _MILLISECOND,
        "envelope": base64.urlsafe_b64encode(delivery.envelope).decode().rstrip("="),
    }


def _text(frame: dict, key: str, *, limit: int = MAX_DELIVERY_ID) -> str:
    value = frame.get(key)
    if not isinstance(value, str) or not 0 < len(value) <= limit:
        raise _Stop(CLOSE_MALFORMED)
    return value


class DeliverySession:
    def __init__(
        self,
        queue: WebhookQueue,
        actor: DeviceActor,
        channel: Channel,
        *,
        wake: asyncio.Event,
        limits: DeliveryLimits = DeliveryLimits(),
    ) -> None:
        self._queue = queue
        self._actor = actor
        self._channel = channel
        self._wake = wake
        self._limits = limits
        self._window = DeliveryWindow(limits)
        self._hooks: list[dict] | None = None
        self._live_hook_ids: set[str] = set()
        self._cursor: str | None = None
        self._readers: dict[str, Callable[[dict], Awaitable[None]]] = {
            "stored": self._on_stored,
            "nack": self._on_nack,
            "outcome": self._on_outcome,
        }

    async def run(self) -> None:
        """Serve until the bridge hangs up or the session closes the socket."""
        try:
            async with asyncio.TaskGroup() as tasks:
                tasks.create_task(self._send_loop())
                tasks.create_task(self._read_loop())
        except* _Stop as stopped:
            await self._close(stopped.exceptions[0].code)
        except* ChannelClosed:
            pass

    async def _close(self, code: int) -> None:
        try:
            await self._channel.close(code)
        except ChannelClosed:
            pass

    # Sending

    async def _send_loop(self) -> None:
        loop = asyncio.get_running_loop()
        while True:
            self._wake.clear()
            await self._pass_tolerating_storage(loop.time)
            try:
                await asyncio.wait_for(
                    self._wake.wait(), self._window.next_due(loop.time())
                )
            except TimeoutError:
                pass

    async def _pass_tolerating_storage(self, clock: Callable[[], float]) -> None:
        try:
            await self._announce_hooks()
            self._window.expire_silent(clock())
            await self._send_pages(clock)
        except HookNotFound:
            raise _Stop(CLOSE_PAIRING_REPLACED) from None
        except SQLAlchemyError as error:
            # The type only: a driver error's text can carry row values.
            logger.warning("webhook socket pass failed: %s", type(error).__name__)

    async def _announce_hooks(self) -> None:
        live = [
            hook
            for hook in await self._queue.hooks(self._actor)
            if hook.state == "active"
        ]
        frames = [_hook_frame(hook) for hook in live]
        if frames == self._hooks:
            return
        kind = "welcome" if self._hooks is None else "hooks"
        await self._channel.send(
            {
                "type": kind,
                "device_epoch": self._actor.authorization_epoch,
                "hooks": frames,
            }
        )
        self._hooks = frames
        self._live_hook_ids = {frame["hook_id"] for frame in frames}

    async def _send_pages(self, clock: Callable[[], float]) -> None:
        for _ in range(self._limits.max_pages):
            page = await self._queue.recover(
                self._actor, self._cursor, self._limits.page_size
            )
            if not await self._send_page(page.deliveries, clock):
                return  # Window full: resume at this page next pass, oldest first.
            self._cursor = page.next_cursor
            if self._cursor is None:
                self._window.cycle_complete()
                return

    async def _send_page(
        self, deliveries: list[RecoveredDelivery], clock: Callable[[], float]
    ) -> bool:
        for delivery in deliveries:
            if self._window.full:
                return False
            if delivery.hook_id in self._live_hook_ids and self._window.may_send(
                delivery, clock()
            ):
                await self._channel.send(_call_frame(delivery))
                self._window.sent(delivery, clock())
        return True

    # Reading

    async def _read_loop(self) -> None:
        while True:
            frame = await self._channel.receive()
            kind = frame.get("type") if isinstance(frame, dict) else None
            reader = self._readers.get(kind) if isinstance(kind, str) else None
            if reader is None:
                raise _Stop(CLOSE_MALFORMED)
            await reader(frame)

    async def _on_stored(self, frame: dict) -> None:
        delivery_id = _text(frame, "delivery_id")
        result = await self._acknowledged(
            self._queue.mark_stored(self._actor, delivery_id)
        )
        if result is None:
            return
        self._window.finished(delivery_id)
        self._wake.set()
        await self._channel.send(
            {"type": "stored_ack", "delivery_id": delivery_id, "result": result.value}
        )

    async def _on_nack(self, frame: dict) -> None:
        delivery_id = _text(frame, "delivery_id")
        if frame.get("reason") not in NACK_REASONS:
            raise _Stop(CLOSE_MALFORMED)
        self._window.failed(delivery_id, asyncio.get_running_loop().time())
        self._wake.set()

    async def _on_outcome(self, frame: dict) -> None:
        delivery_id = _text(frame, "delivery_id")
        status = _text(frame, "status", limit=64)
        if "code" not in frame or not (
            frame["code"] is None or isinstance(frame["code"], str)
        ):
            raise _Stop(CLOSE_MALFORMED)
        try:
            outcome = FinalOutcome(status, frame["code"])
        except ValueError:
            await self._send_outcome_ack(delivery_id, "invalid")
            return
        result = await self._acknowledged(
            self._queue.settle(self._actor, delivery_id, outcome)
        )
        if result is not None:
            await self._send_outcome_ack(delivery_id, result.value)

    async def _send_outcome_ack(self, delivery_id: str, result: str) -> None:
        await self._channel.send(
            {"type": "outcome_ack", "delivery_id": delivery_id, "result": result}
        )

    async def _acknowledged(
        self, acknowledgement: Awaitable[AckResult]
    ) -> AckResult | None:
        """The committed result, or None when there is nothing safe to answer: storage
        failed (the bridge repeats itself) or the pairing was replaced (closes 4409)."""
        try:
            result = await acknowledgement
        except SQLAlchemyError as error:
            logger.warning(
                "webhook socket acknowledgement failed: %s", type(error).__name__
            )
            return None
        if result is AckResult.REFUSED:
            await self._require_current_pairing()
        return result

    async def _require_current_pairing(self) -> None:
        try:
            await self._queue.hooks(self._actor)
        except HookNotFound:
            raise _Stop(CLOSE_PAIRING_REPLACED) from None
