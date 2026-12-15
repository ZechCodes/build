"""Hosted webhook intake: one sender call, checked and bounded before acceptance,
sealed to the device's current recipient key inside the acceptance transaction, and
acknowledged only once the queue committed it.

Order matters: framing and header checks need no database, the credential lookup
is preliminary, the per-hook rate counts attempts, and ``accept`` rechecks the
credential and pairing under the hook lock. After the commit a best-effort wake
tells the device; a failed or absent wake never changes the receipt, since the
device also recovers pending calls on its own.
"""

from __future__ import annotations

import asyncio
import hashlib
import importlib
import inspect
import logging
import math
from collections.abc import Awaitable, Callable, Iterable
from dataclasses import dataclass
from datetime import datetime, timedelta
from uuid import UUID

from sqlalchemy.ext.asyncio import AsyncSession

from buildapp.clock import utc_now
from buildapp.webhook_crypto import MAX_BODY_BYTES, epoch_milliseconds, select_signature_headers, seal_delivery
from buildapp.webhook_crypto import DeliveryBinding as EnvelopeBinding
from buildapp.webhook_queue import DeliveryBinding, IncomingCall, NotAccepting, SealedPayload, WebhookQueue
from buildapp.webhook_recipient_keys import recipient_key_for

SENDER_KEY_HEADERS = ("idempotency-key", "x-github-delivery", "x-gitlab-event-uuid", "webhook-id", "svix-id")
MAX_SENDER_KEY_CHARS = 256
WAKE_MODULE = "buildapp.webhook_socket_wakeups"
DEFAULT_RATE_LIMIT = 120
DEFAULT_RATE_WINDOW = timedelta(minutes=1)
DEFAULT_MAX_TRACKED_HOOKS = 10_000
# The wake only shortens the device's wait; the 202 never waits longer than this for it.
DEFAULT_WAKE_TIMEOUT = 1.0

logger = logging.getLogger(__name__)

RawHeaders = Iterable[tuple[str, bytes]]
Wake = Callable[[UUID], Awaitable[None] | None]


class InvalidCall(ValueError):
    """Headers the envelope cannot carry faithfully: repeated, unprintable or too long."""


class BodyTooLarge(ValueError):
    """The body is over the envelope's 1 MiB limit."""


class RateLimited(Exception):
    def __init__(self, retry_after: int):
        super().__init__("hook is over its call rate")
        self.retry_after = retry_after


@dataclass(frozen=True)
class IntakeReceipt:
    delivery_id: str
    received_at_ms: int
    duplicate: bool

    def as_json(self) -> dict:
        return {"delivery_id": self.delivery_id, "received_at_ms": self.received_at_ms, "duplicate": self.duplicate}


class HookRateLimit:
    """Fixed-window call counts per hook, in process. Bounded: once ``max_tracked``
    hooks are counted, finished windows are dropped, then the oldest entries."""

    def __init__(
        self, limit: int = DEFAULT_RATE_LIMIT, window: timedelta = DEFAULT_RATE_WINDOW, *,
        clock: Callable[[], datetime] = utc_now, max_tracked: int = DEFAULT_MAX_TRACKED_HOOKS,
    ):
        self._limit, self._window, self._clock, self._max_tracked = limit, window, clock, max_tracked
        self._windows: dict[str, tuple[datetime, int]] = {}

    @property
    def tracked(self) -> int:
        return len(self._windows)

    def take(self, hook_id: str) -> None:
        now = self._clock()
        started, count = self._windows.pop(hook_id, (now, 0))
        if now - started >= self._window:
            started, count = now, 0
        self._make_room(now)
        self._windows[hook_id] = (started, count + 1)
        if count >= self._limit:
            raise RateLimited(max(1, math.ceil((started + self._window - now).total_seconds())))

    def _make_room(self, now: datetime) -> None:
        if len(self._windows) < self._max_tracked:
            return
        for key in [key for key, (started, _) in self._windows.items() if now - started >= self._window]:
            del self._windows[key]
        while len(self._windows) >= self._max_tracked:
            del self._windows[next(iter(self._windows))]


def module_wake(sessions) -> Wake:
    """Wake through #1518's socket module when it is installed; otherwise do nothing."""

    async def wake(device_id: UUID) -> None:
        try:
            module = importlib.import_module(WAKE_MODULE)
        except ImportError:
            return
        woken = module.notify_delivery_committed(sessions, device_id)
        if inspect.isawaitable(woken):
            await woken

    return wake


def sender_key(headers: list[tuple[str, bytes]]) -> str | None:
    """The first sender idempotency header present; any of them repeated is refused."""
    found: dict[str, bytes] = {}
    for name, value in headers:
        if name in SENDER_KEY_HEADERS:
            if name in found:
                raise InvalidCall("repeated sender key header")
            found[name] = value
    chosen = next((found[name] for name in SENDER_KEY_HEADERS if name in found), None)
    return None if chosen is None else _sender_key_text(chosen)


def _sender_key_text(raw: bytes) -> str:
    if not 0 < len(raw) <= MAX_SENDER_KEY_CHARS or not all(0x20 <= byte <= 0x7E for byte in raw):
        raise InvalidCall("sender key is not 1-256 printable ASCII characters")
    return raw.decode("ascii")


def checked_headers(headers: RawHeaders) -> list[tuple[str, bytes]]:
    lowered = [(name.lower(), value) for name, value in headers]
    try:
        select_signature_headers(lowered)
    except ValueError:
        raise InvalidCall("signature headers cannot be carried") from None
    return lowered


class WebhookIntake:
    def __init__(
        self, queue: WebhookQueue, *, wake: Wake | None = None, rate: HookRateLimit | None = None,
        wake_timeout: float = DEFAULT_WAKE_TIMEOUT,
    ):
        self._queue, self._wake_timeout = queue, wake_timeout
        self._wake = wake or module_wake(queue.sessions)
        self._rate = rate or HookRateLimit()

    @property
    def queue(self) -> WebhookQueue:
        return self._queue

    async def receive(self, token: str, body: bytes, headers: RawHeaders) -> IntakeReceipt:
        if len(body) > MAX_BODY_BYTES:
            raise BodyTooLarge("body over 1 MiB")
        lowered = checked_headers(headers)
        call = IncomingCall(sender_key(lowered), hashlib.sha256(body).digest(), len(body))
        credential = await self._queue.authenticate(token)
        if credential is None:
            raise NotAccepting("unknown or revoked credential")
        self._rate.take(credential.hook_id)
        sealer = _Sealer(body, lowered)
        receipt = await self._queue.accept_sealing_in_transaction(credential, call, sealer)
        if sealer.device_id is not None:
            await self._wake_safely(sealer.device_id)
        return IntakeReceipt(receipt.delivery_id, epoch_milliseconds(receipt.received_at), receipt.duplicate)

    async def _wake_safely(self, device_id: UUID) -> None:
        try:
            async with asyncio.timeout(self._wake_timeout):
                woken = self._wake(device_id)
                if inspect.isawaitable(woken):
                    await woken
        except Exception as error:  # noqa: BLE001 - the call is committed; only the wake failed
            logger.warning("webhook wake failed after commit: %s", type(error).__name__)


class _Sealer:
    """Seals one call to the pairing's current recipient key, read in the acceptance
    transaction. Remembers the device it sealed for so the caller can wake it."""

    def __init__(self, body: bytes, headers: list[tuple[str, bytes]]):
        self._body, self._headers = body, headers
        self.device_id: UUID | None = None

    async def __call__(self, db: AsyncSession, binding: DeliveryBinding) -> SealedPayload:
        device_id = UUID(binding.device_id)
        recipient = await recipient_key_for(db, device_id, binding.device_epoch)
        envelope_binding = EnvelopeBinding(
            device_id=binding.device_id, hook_id=binding.hook_id, delivery_id=binding.delivery_id,
            handler_revision=binding.handler_revision, device_epoch=binding.device_epoch,
            received_at=binding.received_at,
        )
        sealed = seal_delivery(recipient, envelope_binding, self._body, self._headers)
        self.device_id = device_id
        return SealedPayload(binding, sealed.envelope, sealed.key_version)
