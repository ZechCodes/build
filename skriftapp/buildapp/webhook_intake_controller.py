"""``POST /api/webhooks/calls``: where senders deliver hosted webhook calls.

The per-hook Build credential travels only in ``X-Build-Webhook-Token``; a query
string or ``Authorization`` header is never read. Every refusal happens before the
202, and the 202 comes only after the queue committed the sealed call. Nothing here
logs the credential, the body or any header value.
"""

from __future__ import annotations

import logging

from litestar import Controller, Request, Response, post

from buildapp.webhook_crypto import MAX_BODY_BYTES
from buildapp.webhook_intake import BodyTooLarge, InvalidCall, RateLimited, WebhookIntake
from buildapp.webhook_queue import IdempotencyConflict, InvalidSeal, NotAccepting, QueueFull
from buildapp.webhook_queue_provider import said_of, webhook_queue_for_app
from buildapp.webhook_recipient_keys import NoRecipientKey

INTAKE_PATH = "/api/webhooks/calls"
TOKEN_HEADER = "x-build-webhook-token"
QUEUE_FULL_RETRY_AFTER = 60
NO_STORE = {"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"}

logger = logging.getLogger(__name__)


class Refusal(Exception):
    def __init__(self, status: int, error: str, retry_after: int | None = None):
        super().__init__(error)
        self.status, self.error, self.retry_after = status, error, retry_after

    def response(self) -> Response:
        headers = dict(NO_STORE)
        if self.retry_after is not None:
            headers["Retry-After"] = str(self.retry_after)
        return Response({"error": self.error}, status_code=self.status, headers=headers)


REFUSALS = {
    BodyTooLarge: lambda _: Refusal(413, "request_too_large"),
    InvalidCall: lambda _: Refusal(400, "invalid_headers"),
    NotAccepting: lambda _: Refusal(401, "not_accepting"),
    IdempotencyConflict: lambda _: Refusal(409, "idempotency_conflict"),
    RateLimited: lambda error: Refusal(429, "rate_limited", error.retry_after),
    QueueFull: lambda _: Refusal(503, "queue_full", QUEUE_FULL_RETRY_AFTER),
    NoRecipientKey: lambda _: Refusal(503, "device_key_unavailable"),
    InvalidSeal: lambda _: Refusal(500, "intake_failed"),
}


async def webhook_intake_for_app(app) -> WebhookIntake:
    """The app's intake over its queue, rebuilt only when the queue is. Tests may preset
    ``app.state.webhook_intake``. Without a usable fingerprint key it raises, closing
    intake only."""
    preset = getattr(app.state, "webhook_intake", None)
    if preset is not None:
        return preset
    queue = await webhook_queue_for_app(app)
    built = getattr(app.state, "webhook_built_intake", None)
    if built is None or built.queue is not queue:
        built = WebhookIntake(queue)
        app.state.webhook_built_intake = built
    return built


async def _intake(request: Request) -> WebhookIntake:
    try:
        return await webhook_intake_for_app(request.app)
    except Exception as error:  # noqa: BLE001 - whatever failed, intake alone closes and its text stays unsaid
        logger.error("webhook intake unavailable: %s", said_of(error))
        raise Refusal(503, "intake_unavailable") from None


def _raw_headers(request: Request) -> list[tuple[str, bytes]]:
    return [(name.decode("latin-1").lower(), value) for name, value in request.scope["headers"]]


def _token(headers: list[tuple[str, bytes]]) -> str:
    tokens = [value for name, value in headers if name == TOKEN_HEADER]
    if not tokens:
        raise Refusal(401, "not_accepting")
    if len(tokens) > 1:
        raise Refusal(400, "invalid_headers")
    return tokens[0].decode("latin-1")


def _forwardable(headers: list[tuple[str, bytes]]) -> list[tuple[str, bytes]]:
    return [(name, value) for name, value in headers if name != TOKEN_HEADER]


def _declared_length(headers: list[tuple[str, bytes]]) -> int:
    lengths = [value for name, value in headers if name == "content-length"]
    if len(lengths) > 1 or (lengths and not lengths[0].isdigit()):
        raise Refusal(400, "invalid_headers")
    return int(lengths[0]) if lengths else 0


async def _bounded_body(request: Request, headers: list[tuple[str, bytes]]) -> bytes:
    if _declared_length(headers) > MAX_BODY_BYTES:
        raise Refusal(413, "request_too_large")
    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > MAX_BODY_BYTES:
            raise Refusal(413, "request_too_large")
        body.extend(chunk)
    return bytes(body)


class WebhookIntakeController(Controller):
    @post(INTAKE_PATH, status_code=202)
    async def receive_call(self, request: Request) -> Response:
        try:
            return await _receive(request)
        except Refusal as refusal:
            logger.info("webhook call refused: %s", refusal.error)
            return refusal.response()


async def _receive(request: Request) -> Response:
    headers = _raw_headers(request)
    token = _token(headers)
    body = await _bounded_body(request, headers)
    intake = await _intake(request)
    try:
        receipt = await intake.receive(token, body, _forwardable(headers))
    except tuple(REFUSALS) as error:
        raise REFUSALS[type(error)](error) from None
    return Response(receipt.as_json(), status_code=202, headers=NO_STORE)
