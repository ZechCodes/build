"""Read sides of the hosted webhook queue: the device's recovery feed and the
redacted hook summaries and call history the settings UI shows.

Nothing here returns a sender key, content digest or their MACs; only recovery
returns the sealed envelope, and only to the device pairing it was sealed for.
"""

from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass
from datetime import datetime
from uuid import UUID

from sqlalchemy import Row, Select, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from buildapp.webhook_models import HostedWebhookCredential, HostedWebhookDelivery, HostedWebhookHook
from buildapp.webhook_queue_scope import (
    OPEN_STATUSES,
    Actor,
    DeviceActor,
    HookNotFound,
    after_in_receipt_order,
    as_uuid,
    before_in_receipt_order,
    encode_cursor,
    pairing_replaced,
)


@dataclass(frozen=True)
class RecoveredDelivery:
    delivery_id: str
    hook_id: str
    project_id: str
    target_agent_id: str
    handler_revision: str
    device_epoch: int
    key_version: int
    received_at: datetime
    expires_at: datetime
    envelope: bytes


@dataclass(frozen=True)
class RecoveryPage:
    deliveries: list[RecoveredDelivery]
    next_cursor: str | None


@dataclass(frozen=True)
class HookSummary:
    hook_id: str
    label: str
    state: str
    project_id: str
    target_agent_id: str
    handler_revision: str
    created_at: datetime
    pending_count: int
    oldest_pending_received_at: datetime | None
    stored_count: int
    oldest_stored_received_at: datetime | None
    credential_version: int
    rotated_at: datetime | None
    previous_valid_until: datetime | None


@dataclass(frozen=True)
class CallView:
    """One call's redacted history."""

    delivery_id: str
    status: str
    received_at: datetime
    expires_at: datetime
    stored_at: datetime | None
    closed_at: datetime | None
    closed_code: str | None
    settled_at: datetime | None
    failure_code: str | None
    body_bytes: int
    key_version: int


@dataclass(frozen=True)
class CallPage:
    calls: list[CallView]
    next_cursor: str | None


def _page_bounds(limit: int) -> int:
    if not 1 <= limit <= 500:
        raise ValueError("limit must be between 1 and 500")
    return limit


def _next_cursor(rows: list[HostedWebhookDelivery], limit: int) -> str | None:
    if len(rows) <= limit:
        return None
    last = rows[limit - 1]
    return encode_cursor(last.received_at, last.id)


async def recover(db: AsyncSession, actor: DeviceActor, now: datetime, after: str | None, limit: int) -> RecoveryPage:
    """Pending, unexpired calls for this pairing, oldest first."""
    limit = _page_bounds(limit)
    pairing = await actor.pairing(db)
    statement = (
        select(HostedWebhookDelivery, HostedWebhookHook)
        .join(HostedWebhookHook, HostedWebhookHook.id == HostedWebhookDelivery.hook_id)
        .where(actor.delivery_scope(pairing), HostedWebhookDelivery.status == "pending", HostedWebhookDelivery.expires_at > now)
        .order_by(HostedWebhookDelivery.received_at, HostedWebhookDelivery.id)
        .limit(limit + 1)
    )
    if after is not None:
        statement = statement.where(after_in_receipt_order(after))
    pairs = (await db.execute(statement)).all()
    deliveries = [_recovered(delivery, hook) for delivery, hook in pairs[:limit]]
    return RecoveryPage(deliveries, _next_cursor([delivery for delivery, _ in pairs], limit))


def _recovered(delivery: HostedWebhookDelivery, hook: HostedWebhookHook) -> RecoveredDelivery:
    return RecoveredDelivery(
        delivery_id=str(delivery.id), hook_id=str(hook.id), project_id=hook.project_id,
        target_agent_id=hook.target_agent_id, handler_revision=delivery.handler_revision,
        device_epoch=delivery.device_epoch, key_version=delivery.key_version,
        received_at=delivery.received_at, expires_at=delivery.expires_at, envelope=delivery.envelope,
    )


async def hooks(db: AsyncSession, actor: Actor, now: datetime, project_id: str | None) -> list[HookSummary]:
    statement: Select = select(HostedWebhookHook, pairing_replaced()).where(await actor.hook_scope(db))
    if project_id is not None:
        statement = statement.where(HostedWebhookHook.project_id == project_id)
    rows = (await db.execute(statement.order_by(HostedWebhookHook.created_at, HostedWebhookHook.id))).all()
    return await summaries(db, [tuple(row) for row in rows], now)


async def summaries(
    db: AsyncSession, rows: list[tuple[HostedWebhookHook, bool]], now: datetime,
) -> list[HookSummary]:
    """Summaries of hooks already read with their ``pairing_replaced()`` flag, in order."""
    ids = [row.id for row, _ in rows]
    backlog = await _open_backlog(db, ids)
    credentials = await _credentials_by_hook(db, ids)
    return [
        _summary(row, _state(row, replaced), backlog[row.id], credentials[row.id], now)
        for row, replaced in rows
    ]


def _state(hook: HostedWebhookHook, replaced: bool) -> str:
    if hook.deleted_at is not None:
        return "revoked"
    return "pairing_replaced" if replaced else "active"


async def _open_backlog(db: AsyncSession, ids: list[UUID]) -> dict[UUID, dict[str, tuple[int, datetime]]]:
    """Per hook, the count and oldest receipt time of its ``pending`` and ``stored`` calls."""
    statement = (
        select(
            HostedWebhookDelivery.hook_id, HostedWebhookDelivery.status,
            func.count(), func.min(HostedWebhookDelivery.received_at),
        )
        .where(HostedWebhookDelivery.hook_id.in_(ids), HostedWebhookDelivery.status.in_(OPEN_STATUSES))
        .group_by(HostedWebhookDelivery.hook_id, HostedWebhookDelivery.status)
    )
    grouped: dict[UUID, dict[str, tuple[int, datetime]]] = defaultdict(dict)
    for hook_id, status, count, oldest in (await db.execute(statement)).all():
        grouped[hook_id][status] = (count, oldest)
    return grouped


async def _credentials_by_hook(db: AsyncSession, ids: list[UUID]) -> dict[UUID, dict[int, HostedWebhookCredential]]:
    grouped: dict[UUID, dict[int, HostedWebhookCredential]] = defaultdict(dict)
    for credential in await db.scalars(select(HostedWebhookCredential).where(HostedWebhookCredential.hook_id.in_(ids))):
        grouped[credential.hook_id][credential.version] = credential
    return grouped


_NO_CALLS: tuple[int, datetime | None] = (0, None)


def _summary(
    hook: HostedWebhookHook, state: str, backlog: dict[str, tuple[int, datetime]],
    credentials: dict[int, HostedWebhookCredential], now: datetime,
) -> HookSummary:
    version = max(credentials)
    current = credentials[version]
    pending = backlog.get("pending", _NO_CALLS)
    stored = backlog.get("stored", _NO_CALLS)
    return HookSummary(
        hook_id=str(hook.id), label=hook.label, state=state,
        project_id=hook.project_id, target_agent_id=hook.target_agent_id,
        handler_revision=hook.handler_revision, created_at=hook.created_at,
        pending_count=pending[0], oldest_pending_received_at=pending[1],
        stored_count=stored[0], oldest_stored_received_at=stored[1],
        credential_version=version, rotated_at=current.created_at if version > 1 else None,
        previous_valid_until=_overlap_end(credentials.get(version - 1), now),
    )


def _overlap_end(previous: HostedWebhookCredential | None, now: datetime) -> datetime | None:
    if previous is None or previous.revoked_at is not None or previous.expires_at is None:
        return None
    return previous.expires_at if previous.expires_at > now else None


async def calls(db: AsyncSession, actor: Actor, hook_id: UUID | str, after: str | None, limit: int) -> CallPage:
    """One hook's calls, newest first, including a deleted hook's history."""
    limit = _page_bounds(limit)
    hook = await db.scalar(select(HostedWebhookHook.id).where(HostedWebhookHook.id == as_uuid(hook_id), await actor.hook_scope(db)))
    if hook is None:
        raise HookNotFound(str(hook_id))
    statement = (
        select(HostedWebhookDelivery)
        .where(HostedWebhookDelivery.hook_id == hook)
        .order_by(HostedWebhookDelivery.received_at.desc(), HostedWebhookDelivery.id.desc())
        .limit(limit + 1)
    )
    if after is not None:
        statement = statement.where(before_in_receipt_order(after))
    rows = list(await db.scalars(statement))
    return CallPage([call_view(row) for row in rows[:limit]], _next_cursor(rows, limit))


CALL_METADATA = (
    HostedWebhookDelivery.id, HostedWebhookDelivery.hook_id, HostedWebhookDelivery.status,
    HostedWebhookDelivery.received_at, HostedWebhookDelivery.expires_at, HostedWebhookDelivery.stored_at,
    HostedWebhookDelivery.closed_at, HostedWebhookDelivery.closed_code, HostedWebhookDelivery.settled_at,
    HostedWebhookDelivery.failure_code, HostedWebhookDelivery.body_bytes, HostedWebhookDelivery.key_version,
)
"""The delivery columns a ``CallView`` and its ordering/grouping need, never the
envelope or MACs: select these for metadata reads rather than whole rows."""


def call_metadata() -> Select:
    return select(*CALL_METADATA)


def call_view(row: HostedWebhookDelivery | Row) -> CallView:
    """A call's view from a whole delivery row or a ``call_metadata()`` row."""
    return CallView(
        delivery_id=str(row.id), status=row.status, received_at=row.received_at,
        expires_at=row.expires_at, stored_at=row.stored_at, closed_at=row.closed_at, closed_code=row.closed_code,
        settled_at=row.settled_at, failure_code=row.failure_code,
        body_bytes=row.body_bytes, key_version=row.key_version,
    )
