"""The device's bounded history reads: one hook's calls, newest first, and the hook
inventory in creation order, each at most ``MAX_PAGE`` rows per page.

A device reads the hooks its id holds for the owner of its current pairing,
including hooks from earlier pairings of the same device for that owner (shown
``pairing_replaced``), so settings keep their redacted history until the hosted sweep
removes them. A device re-paired to another account sees none of them.

Rows are the redacted queue projections (``webhook_queue_views``): no envelope,
sender key, content digest, MAC or secret. Pages are keyset pages behind opaque
cursors bound to the read, the device, its current pairing and the hook or project
scope (``webhook_history_cursor``).
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime
from typing import TypeVar
from uuid import UUID

from sqlalchemy import ColumnElement, and_, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from buildapp import webhook_queue_views as views
from buildapp.webhook_history_cursor import Binding, HistoryCursors, Position, epoch_microseconds
from buildapp.webhook_models import HostedWebhookDelivery, HostedWebhookHook
from buildapp.webhook_queue import WebhookQueue, require_identifier
from buildapp.webhook_queue_scope import (
    CurrentPairing,
    DeviceActor,
    HookNotFound,
    as_uuid,
    pairing_replaced,
)
from buildapp.webhook_queue_views import CallView, HookSummary

MAX_PAGE = 100
CURSOR_KEY_PURPOSE = b"history-cursor"

Row = TypeVar("Row")


@dataclass(frozen=True)
class CallHistoryPage:
    calls: list[CallView]
    next_cursor: str | None


@dataclass(frozen=True)
class HookEntry:
    summary: HookSummary
    # The hook's newest call, or None before its first.
    last_call: CallView | None

    @property
    def hook_id(self) -> str:
        return self.summary.hook_id

    @property
    def state(self) -> str:
        return self.summary.state

    @property
    def project_id(self) -> str:
        return self.summary.project_id


@dataclass(frozen=True)
class HookInventoryPage:
    hooks: list[HookEntry]
    next_cursor: str | None


def _limit(limit: object) -> int:
    if type(limit) is not int or not 1 <= limit <= MAX_PAGE:
        raise ValueError(f"limit must be an integer from 1 to {MAX_PAGE}")
    return limit


def _cursor(cursor: object) -> str | None:
    if cursor is not None and not isinstance(cursor, str):
        raise ValueError("cursor must be a string or null")
    return cursor


def _project(project_id: object) -> str | None:
    if project_id is not None:
        require_identifier(project_id, "project_id")
    return project_id


def _binding(read: str, actor: DeviceActor, pairing: CurrentPairing, scope: str | None) -> Binding:
    return (
        read, str(actor.device_id), actor.authorization_epoch,
        epoch_microseconds(pairing.created_at), scope,
    )


def _visible_hooks(actor: DeviceActor, pairing: CurrentPairing) -> ColumnElement[bool]:
    """This device's hooks for its current owner, from any of its pairings."""
    return and_(
        HostedWebhookHook.device_id == actor.device_id,
        HostedWebhookHook.owner_user_id == pairing.owner_user_id,
    )


def _newer_calls_than(position: Position) -> ColumnElement[bool]:
    return or_(
        HostedWebhookDelivery.received_at < position.at,
        and_(HostedWebhookDelivery.received_at == position.at, HostedWebhookDelivery.id < position.row_id),
    )


def _hooks_after(position: Position) -> ColumnElement[bool]:
    return or_(
        HostedWebhookHook.created_at > position.at,
        and_(HostedWebhookHook.created_at == position.at, HostedWebhookHook.id > position.row_id),
    )


async def _last_calls(db: AsyncSession, hook_ids: list[UUID]) -> dict[UUID, CallView]:
    rank = func.row_number().over(
        partition_by=HostedWebhookDelivery.hook_id,
        order_by=(HostedWebhookDelivery.received_at.desc(), HostedWebhookDelivery.id.desc()),
    ).label("rank")
    ranked = select(HostedWebhookDelivery.id, rank).where(HostedWebhookDelivery.hook_id.in_(hook_ids)).subquery()
    newest = select(HostedWebhookDelivery).join(ranked, ranked.c.id == HostedWebhookDelivery.id).where(ranked.c.rank == 1)
    return {row.hook_id: views.call_view(row) for row in await db.scalars(newest)}


class WebhookHistory:
    def __init__(
        self, sessions: async_sessionmaker[AsyncSession], cursors: HistoryCursors, clock: Callable[[], datetime],
    ):
        self._sessions = sessions
        self._cursors = cursors
        self._clock = clock

    @classmethod
    def for_queue(cls, queue: WebhookQueue) -> WebhookHistory:
        return cls(queue.sessions, HistoryCursors(queue.derived_key(CURSOR_KEY_PURPOSE)), queue.clock)

    def _position(self, binding: Binding, cursor: str | None) -> Position | None:
        return None if cursor is None else self._cursors.open(binding, cursor)

    def _next_cursor(
        self, binding: Binding, rows: list[Row], limit: int, position_of: Callable[[Row], Position],
    ) -> str | None:
        return self._cursors.issue(binding, position_of(rows[limit - 1])) if len(rows) > limit else None

    async def calls(
        self, actor: DeviceActor, hook_id: str, cursor: object, limit: object,
    ) -> CallHistoryPage:
        """One visible hook's calls, newest first (receipt time, then id)."""
        limit, cursor, hook = _limit(limit), _cursor(cursor), as_uuid(hook_id)
        async with self._sessions() as db:
            pairing = await actor.pairing(db)
            binding = _binding("calls", actor, pairing, str(hook or hook_id))
            position = self._position(binding, cursor)
            await self._require_hook(db, actor, pairing, hook, hook_id)
            statement = (
                select(HostedWebhookDelivery).where(HostedWebhookDelivery.hook_id == hook)
                .order_by(HostedWebhookDelivery.received_at.desc(), HostedWebhookDelivery.id.desc())
                .limit(limit + 1)
            )
            if position is not None:
                statement = statement.where(_newer_calls_than(position))
            rows = list(await db.scalars(statement))
        return CallHistoryPage(
            [views.call_view(row) for row in rows[:limit]],
            self._next_cursor(binding, rows, limit, lambda row: Position(row.received_at, row.id)),
        )

    @staticmethod
    async def _require_hook(
        db: AsyncSession, actor: DeviceActor, pairing: CurrentPairing, hook: UUID | None, hook_id: str,
    ) -> None:
        found = None if hook is None else await db.scalar(
            select(HostedWebhookHook.id).where(HostedWebhookHook.id == hook, _visible_hooks(actor, pairing))
        )
        if found is None:
            raise HookNotFound(str(hook_id))

    async def hooks(
        self, actor: DeviceActor, project_id: object, cursor: object, limit: object,
    ) -> HookInventoryPage:
        """Visible hooks in creation order (time, then id), optionally one project's."""
        limit, cursor, project_id = _limit(limit), _cursor(cursor), _project(project_id)
        now = self._clock()
        async with self._sessions() as db:
            pairing = await actor.pairing(db)
            binding = _binding("hooks", actor, pairing, project_id)
            position = self._position(binding, cursor)
            rows = await self._hook_rows(db, actor, pairing, project_id, position, limit)
            page = rows[:limit]
            summaries = await views.summaries(db, page, now)
            last_calls = await _last_calls(db, [hook.id for hook, _ in page])
        return HookInventoryPage(
            [HookEntry(summary, last_calls.get(hook.id)) for summary, (hook, _) in zip(summaries, page)],
            self._next_cursor(binding, rows, limit, lambda row: Position(row[0].created_at, row[0].id)),
        )

    @staticmethod
    async def _hook_rows(
        db: AsyncSession, actor: DeviceActor, pairing: CurrentPairing,
        project_id: str | None, position: Position | None, limit: int,
    ) -> list[tuple[HostedWebhookHook, bool]]:
        statement = (
            select(HostedWebhookHook, pairing_replaced()).where(_visible_hooks(actor, pairing))
            .order_by(HostedWebhookHook.created_at, HostedWebhookHook.id).limit(limit + 1)
        )
        if project_id is not None:
            statement = statement.where(HostedWebhookHook.project_id == project_id)
        if position is not None:
            statement = statement.where(_hooks_after(position))
        return [tuple(row) for row in (await db.execute(statement)).all()]
