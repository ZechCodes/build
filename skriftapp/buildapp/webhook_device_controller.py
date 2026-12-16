"""A paired device's webhook management API, under ``/api/devices/{id}/webhooks``.

Every request carries ``Authorization: Build-Device <compact JWS>`` signed by the
device's identity key and bound to the method, exact path and exact body
(``webhook_device_auth``). The proof is checked and spent in its own transaction,
which commits before the service call takes its own locks and re-checks the
pairing through the pinned actor. Secrets appear only in the reply that created
them. Nothing here logs a proof, secret or body.
"""

from __future__ import annotations

import json
import logging
from collections.abc import Awaitable, Callable
from datetime import datetime, timedelta, timezone
from typing import Any
from uuid import UUID

from litestar import Controller, Request, Response, get, post
from litestar.di import Provide
from litestar.exceptions import NotAuthorizedException
from sqlalchemy.ext.asyncio import AsyncSession

from buildapp.clock import utc_now
from buildapp.email_message import provide_public_base_url
from buildapp.webhook_crypto import epoch_milliseconds
from buildapp.webhook_device_auth import authenticate_device_request
from buildapp.webhook_history import HookEntry, WebhookHistory
from buildapp.webhook_history_cursor import CursorConflict
from buildapp.webhook_hook_lifecycle import (
    HookLifecycle,
    OperationConflict,
    PendingChanged,
)
from buildapp.webhook_queue import (
    HookNotFound,
    HookRegistration,
    RegistrationConflict,
    WebhookQueue,
)
from buildapp.webhook_queue_provider import app_session_maker, said_of, webhook_queue_for_app
from buildapp.webhook_queue_scope import DeviceActor
from buildapp.webhook_recipient_keys import (
    InvalidKeyRegistration,
    KeyReceipt,
    KeyRegistration,
    RecipientKeyConflict,
    RecipientKeys,
)

ROUTES = "/api/devices/{device_id:uuid}/webhooks"
SCHEME = "Build-Device "
MAX_MANAGEMENT_BODY_BYTES = 64 * 1024
_EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)
_ONE_MS = timedelta(milliseconds=1)
NO_STORE = {"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"}

logger = logging.getLogger(__name__)


def webhook_routes(device_id: UUID) -> str:
    return f"/api/devices/{device_id}/webhooks"


class Refusal(Exception):
    def __init__(self, status: int, error: str, **detail: Any):
        super().__init__(error)
        self.status, self.payload = status, {"error": error, **detail}


REFUSALS: dict[type[Exception], Callable[[Exception], Refusal]] = {
    NotAuthorizedException: lambda _: Refusal(401, "device_proof_refused"),
    InvalidKeyRegistration: lambda _: Refusal(400, "invalid_key_registration"),
    RecipientKeyConflict: lambda _: Refusal(409, "recipient_key_conflict"),
    RegistrationConflict: lambda _: Refusal(409, "registration_conflict"),
    OperationConflict: lambda _: Refusal(409, "operation_conflict"),
    PendingChanged: lambda error: Refusal(409, "pending_changed", pending=error.actual),
    HookNotFound: lambda _: Refusal(404, "hook_not_found"),
    CursorConflict: lambda _: Refusal(409, "cursor_conflict"),
    ValueError: lambda _: Refusal(400, "invalid_request"),
    TypeError: lambda _: Refusal(400, "invalid_request"),
}


def _refusal(error: Exception) -> Refusal:
    for kind in type(error).__mro__:
        if kind in REFUSALS:
            return REFUSALS[kind](error)
    raise error


def _reply(payload: dict, status: int = 200) -> Response:
    return Response(payload, status_code=status, headers=NO_STORE)


def _ms(moment: datetime | None) -> int | None:
    """Whole UTC milliseconds, floored: row times keep the database's precision."""
    return (
        None
        if moment is None
        else epoch_milliseconds(_EPOCH + (moment - _EPOCH) // _ONE_MS * _ONE_MS)
    )


class Services:
    """The management services an app uses; tests may preset any on ``app.state``."""

    def __init__(self, app):
        sessions = app_session_maker(app)
        state = app.state
        self.keys: RecipientKeys = getattr(
            state, "webhook_recipient_keys", None
        ) or RecipientKeys(sessions)
        self.lifecycle: HookLifecycle = getattr(
            state, "webhook_hook_lifecycle", None
        ) or HookLifecycle(sessions)
        self._app = app

    async def queue(self) -> WebhookQueue:
        try:
            return await webhook_queue_for_app(self._app)
        except Exception as error:  # noqa: BLE001 - whatever failed, hook management closes and its text stays unsaid
            logger.error("webhook management unavailable: %s", said_of(error))
            raise Refusal(503, "webhooks_unavailable") from None

    async def history(self) -> WebhookHistory:
        return WebhookHistory.for_queue(await self.queue())


async def _body(request: Request) -> bytes:
    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > MAX_MANAGEMENT_BODY_BYTES:
            raise Refusal(413, "request_too_large")
        body.extend(chunk)
    return bytes(body)


def _proof(request: Request) -> str:
    values = request.headers.getall("authorization", [])
    if len(values) != 1 or not values[0].startswith(SCHEME):
        raise NotAuthorizedException()
    return values[0].removeprefix(SCHEME)


def _object(body: bytes) -> dict:
    try:
        payload = json.loads(body)
    except (ValueError, RecursionError):
        raise Refusal(400, "invalid_request") from None
    if not isinstance(payload, dict):
        raise Refusal(400, "invalid_request")
    return payload


Operation = Callable[[Services, DeviceActor, bytes], Awaitable[Response]]


async def _signed(
    request: Request,
    db: AsyncSession,
    device_id: UUID,
    issuer: str,
    operation: Operation,
) -> Response:
    try:
        body = await _body(request)
        actor = await authenticate_device_request(
            db,
            device_id=device_id,
            proof=_proof(request),
            method=request.method,
            path=request.scope["path"],
            body=body,
            issuer=issuer,
            now=utc_now(),
        )
        await db.commit()
        return await operation(Services(request.app), actor, body)
    except Refusal as refusal:
        return _refused(refusal)
    except tuple(REFUSALS) as error:
        return _refused(_refusal(error))


def _refused(refusal: Refusal) -> Response:
    logger.info("webhook management refused: %s", refusal.payload["error"])
    return _reply(refusal.payload, refusal.status)


def _key_json(receipt: KeyReceipt) -> dict:
    return {
        "key_version": receipt.key_version,
        "device_epoch": receipt.device_epoch,
        "state": receipt.state,
        "registered_at_ms": _ms(receipt.registered_at),
        "retired_at_ms": _ms(receipt.retired_at),
    }


def _summary_json(summary) -> dict:
    return {
        "hook_id": summary.hook_id,
        "label": summary.label,
        "state": summary.state,
        "project_id": summary.project_id,
        "target_agent_id": summary.target_agent_id,
        "handler_revision": summary.handler_revision,
        "created_at_ms": _ms(summary.created_at),
        "pending_count": summary.pending_count,
        "oldest_pending_received_at_ms": _ms(summary.oldest_pending_received_at),
        "stored_count": summary.stored_count,
        "oldest_stored_received_at_ms": _ms(summary.oldest_stored_received_at),
        "credential_version": summary.credential_version,
        "rotated_at_ms": _ms(summary.rotated_at),
        "previous_valid_until_ms": _ms(summary.previous_valid_until),
    }


def _call_json(call) -> dict:
    return {
        "delivery_id": call.delivery_id,
        "status": call.status,
        "received_at_ms": _ms(call.received_at),
        "expires_at_ms": _ms(call.expires_at),
        "stored_at_ms": _ms(call.stored_at),
        "closed_at_ms": _ms(call.closed_at),
        "closed_code": call.closed_code,
        "settled_at_ms": _ms(call.settled_at),
        "failure_code": call.failure_code,
        "body_bytes": call.body_bytes,
    }


def _entry_json(entry: HookEntry) -> dict:
    last_call = None if entry.last_call is None else _call_json(entry.last_call)
    return {**_summary_json(entry.summary), "last_call": last_call}


def _fields(payload: dict, names: tuple[str, ...]) -> list:
    if set(payload) != set(names):
        raise Refusal(400, "invalid_request")
    return [payload[name] for name in names]


async def _list_keys(services: Services, actor: DeviceActor, _body: bytes) -> Response:
    listing = await services.keys.listing(actor)
    return _reply(
        {
            "device_epoch": listing.device_epoch,
            "keys": [_key_json(key) for key in listing.keys],
        }
    )


async def _register_key(
    services: Services, actor: DeviceActor, body: bytes
) -> Response:
    registration = KeyRegistration(*_fields(_object(body), KeyRegistration._fields))
    return _reply(_key_json(await services.keys.register(actor, registration)))


def _withdraw_key(key_version: int) -> Operation:
    async def withdraw(services: Services, actor: DeviceActor, body: bytes) -> Response:
        _fields(_object(body), ())
        return _reply(_key_json(await services.keys.withdraw(actor, key_version)))

    return withdraw


async def _list_hooks(services: Services, actor: DeviceActor, _body: bytes) -> Response:
    queue = await services.queue()
    return _reply(
        {"hooks": [_summary_json(summary) for summary in await queue.hooks(actor)]}
    )


async def _hook_inventory(
    services: Services, actor: DeviceActor, body: bytes
) -> Response:
    project_id, cursor, limit = _fields(
        _object(body), ("project_id", "cursor", "limit")
    )
    history = await services.history()
    page = await history.hooks(actor, project_id, cursor, limit)
    return _reply(
        {
            "hooks": [_entry_json(entry) for entry in page.hooks],
            "next_cursor": page.next_cursor,
        }
    )


def _call_history(hook_id: str) -> Operation:
    async def calls(services: Services, actor: DeviceActor, body: bytes) -> Response:
        cursor, limit = _fields(_object(body), ("cursor", "limit"))
        history = await services.history()
        page = await history.calls(actor, hook_id, cursor, limit)
        return _reply(
            {
                "calls": [_call_json(call) for call in page.calls],
                "next_cursor": page.next_cursor,
            }
        )

    return calls


async def _register_hook(
    services: Services, actor: DeviceActor, body: bytes
) -> Response:
    names = (
        "registration_key",
        "project_id",
        "target_agent_id",
        "handler_revision",
        "label",
    )
    queue = await services.queue()
    registered = await queue.register(
        actor, HookRegistration(*_fields(_object(body), names))
    )
    payload = {
        "hook_id": registered.hook_id,
        "secret": registered.secret,
        "created": registered.created,
    }
    return _reply(payload, 201 if registered.created else 200)


def _rotate_hook(hook_id: str) -> Operation:
    async def rotate(services: Services, actor: DeviceActor, body: bytes) -> Response:
        mode, operation_id = _fields(_object(body), ("mode", "operation_id"))
        receipt = await services.lifecycle.rotate(actor, hook_id, mode, operation_id)
        return _reply(
            {
                "hook_id": receipt.hook_id,
                "key_version": receipt.key_version,
                "rotated_at_ms": _ms(receipt.rotated_at),
                "previous_valid_until_ms": _ms(receipt.previous_valid_until),
                "secret": receipt.secret,
                "replayed": receipt.replayed,
            }
        )

    return rotate


def _delete_hook(hook_id: str) -> Operation:
    async def delete(services: Services, actor: DeviceActor, body: bytes) -> Response:
        expected, operation_id = _fields(
            _object(body), ("expected_pending", "operation_id")
        )
        receipt = await services.lifecycle.delete(
            actor, hook_id, expected, operation_id
        )
        return _reply(
            {
                "hook_id": receipt.hook_id,
                "cancelled": receipt.cancelled,
                "deleted_at_ms": _ms(receipt.deleted_at),
                "replayed": receipt.replayed,
            }
        )

    return delete


class WebhookDeviceController(Controller):
    path = ROUTES
    dependencies = {
        "public_base_url": Provide(provide_public_base_url, sync_to_thread=False)
    }

    @get("/recipient-keys")
    async def list_recipient_keys(
        self,
        device_id: UUID,
        request: Request,
        db_session: AsyncSession,
        public_base_url: str,
    ) -> Response:
        return await _signed(
            request, db_session, device_id, public_base_url, _list_keys
        )

    @post("/recipient-keys", status_code=200)
    async def register_recipient_key(
        self,
        device_id: UUID,
        request: Request,
        db_session: AsyncSession,
        public_base_url: str,
    ) -> Response:
        return await _signed(
            request, db_session, device_id, public_base_url, _register_key
        )

    @post("/recipient-keys/{key_version:int}/withdraw", status_code=200)
    async def withdraw_recipient_key(
        self,
        device_id: UUID,
        key_version: int,
        request: Request,
        db_session: AsyncSession,
        public_base_url: str,
    ) -> Response:
        return await _signed(
            request, db_session, device_id, public_base_url, _withdraw_key(key_version)
        )

    @get("/hooks")
    async def list_hooks(
        self,
        device_id: UUID,
        request: Request,
        db_session: AsyncSession,
        public_base_url: str,
    ) -> Response:
        return await _signed(
            request, db_session, device_id, public_base_url, _list_hooks
        )

    @post("/hooks", status_code=201)
    async def register_hook(
        self,
        device_id: UUID,
        request: Request,
        db_session: AsyncSession,
        public_base_url: str,
    ) -> Response:
        return await _signed(
            request, db_session, device_id, public_base_url, _register_hook
        )

    @post("/hooks/list", status_code=200)
    async def list_hooks_page(
        self,
        device_id: UUID,
        request: Request,
        db_session: AsyncSession,
        public_base_url: str,
    ) -> Response:
        return await _signed(
            request, db_session, device_id, public_base_url, _hook_inventory
        )

    @post("/hooks/{hook_id:str}/calls", status_code=200)
    async def hook_calls(
        self,
        device_id: UUID,
        hook_id: str,
        request: Request,
        db_session: AsyncSession,
        public_base_url: str,
    ) -> Response:
        return await _signed(
            request, db_session, device_id, public_base_url, _call_history(hook_id)
        )

    @post("/hooks/{hook_id:str}/rotate", status_code=200)
    async def rotate_hook(
        self,
        device_id: UUID,
        hook_id: str,
        request: Request,
        db_session: AsyncSession,
        public_base_url: str,
    ) -> Response:
        return await _signed(
            request, db_session, device_id, public_base_url, _rotate_hook(hook_id)
        )

    @post("/hooks/{hook_id:str}/delete", status_code=200)
    async def delete_hook(
        self,
        device_id: UUID,
        hook_id: str,
        request: Request,
        db_session: AsyncSession,
        public_base_url: str,
    ) -> Response:
        return await _signed(
            request, db_session, device_id, public_base_url, _delete_hook(hook_id)
        )
