"""Device-driven hook rotation and deletion, safe to retry.

Each request carries the device's own operation id. The outcome is recorded in the
same transaction as the change, scoped to the pairing (device row and epoch), and a
retry with the same id and request returns it: a lost reply never rotates twice and
never shows a secret again, and a repeated deletion returns its first result. The
same id for a different request conflicts. Receipts are kept ``OPERATION_RETENTION``.

A deletion names how many open (pending or stored) calls the device saw. It is
counted under the hook lock that acceptance also takes, so a call accepted after the
device looked refuses the deletion instead of being cancelled unseen."""

from __future__ import annotations

import re
from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from uuid import UUID, uuid4

from sqlalchemy import delete, func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from buildapp.clock import utc_now
from buildapp.webhook_crypto import epoch_milliseconds
from buildapp.webhook_ingress_models import HostedWebhookOperation as Operation
from buildapp.webhook_models import HostedWebhookDelivery, HostedWebhookHook
from buildapp.webhook_queue import MAX_CREDENTIAL_OVERLAP, delete_hook, rotate_credentials
from buildapp.webhook_queue_scope import (
    OPEN_STATUSES,
    CurrentPairing,
    DeviceActor,
    HookNotFound,
    as_uuid,
    whole_milliseconds,
)

OPERATION_RETENTION = timedelta(days=30)
ROTATION_MODES = {"immediate": None, "overlap": MAX_CREDENTIAL_OVERLAP}
_OPERATION_ID = re.compile(r"[A-Za-z0-9._:-]{1,128}")
_EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)


class OperationConflict(ValueError):
    """The operation id was already used for a different request."""


class PendingChanged(ValueError):
    """The hook's open calls differ from the count the device saw; nothing changed."""

    def __init__(self, actual: int):
        super().__init__("open calls changed since the device counted them")
        self.actual = actual


@dataclass(frozen=True)
class RotationReceipt:
    hook_id: str
    key_version: int
    rotated_at: datetime
    previous_valid_until: datetime | None
    # Shown once; None on a replayed receipt.
    secret: str | None
    replayed: bool


@dataclass(frozen=True)
class DeletionReceipt:
    hook_id: str
    cancelled: int
    deleted_at: datetime
    replayed: bool


def _require_operation_id(operation_id: object) -> str:
    if not isinstance(operation_id, str) or not _OPERATION_ID.fullmatch(operation_id):
        raise ValueError("operation_id must match [A-Za-z0-9._:-]{1,128}")
    return operation_id


def _require_count(expected: object) -> int:
    if type(expected) is not int or expected < 0:
        raise ValueError("expected_pending must be a non-negative integer")
    return expected


def _ms(moment: datetime | None) -> int | None:
    return None if moment is None else epoch_milliseconds(moment)


def _from_ms(ms: int | None) -> datetime | None:
    return None if ms is None else _EPOCH + timedelta(milliseconds=ms)


@dataclass(frozen=True)
class _Request:
    kind: str
    hook_id: UUID
    detail: str


class HookLifecycle:
    def __init__(self, sessions: async_sessionmaker[AsyncSession], *, clock: Callable[[], datetime] = utc_now):
        self._sessions = sessions
        self._clock = clock

    async def rotate(self, actor: DeviceActor, hook_id: UUID | str, mode: str, operation_id: str) -> RotationReceipt:
        """``mode`` is "immediate" (the old secret stops now) or "overlap" (it keeps
        working for ``MAX_CREDENTIAL_OVERLAP``)."""
        if not isinstance(mode, str) or mode not in ROTATION_MODES:
            raise ValueError("mode must be 'immediate' or 'overlap'")
        request = _Request("rotate", self._hook_uuid(hook_id), mode)
        async with self._sessions.begin() as db:
            hook, prior = await self._locked(db, actor, request, _require_operation_id(operation_id))
            if prior is not None:
                return _rotation_replay(prior)
            now = whole_milliseconds(self._clock())
            overlap = ROTATION_MODES[mode]
            rotation = await rotate_credentials(db, hook, None if overlap is None else now + overlap, now)
            receipt = RotationReceipt(
                str(hook.id), rotation.version, now, rotation.previous_valid_until, rotation.secret, False,
            )
            await self._record(db, actor, hook, request, operation_id, now, {
                "key_version": receipt.key_version, "rotated_at_ms": _ms(now),
                "previous_valid_until_ms": _ms(receipt.previous_valid_until),
            })
        return receipt

    async def delete(
        self, actor: DeviceActor, hook_id: UUID | str, expected_pending: int, operation_id: str,
    ) -> DeletionReceipt:
        request = _Request("delete", self._hook_uuid(hook_id), f"expected:{_require_count(expected_pending)}")
        async with self._sessions.begin() as db:
            hook, prior = await self._locked(db, actor, request, _require_operation_id(operation_id))
            if prior is not None:
                return DeletionReceipt(str(prior.hook_id), prior.result["cancelled"],
                                       _from_ms(prior.result["deleted_at_ms"]), True)
            actual = await _open_calls(db, hook)
            if actual != expected_pending:
                raise PendingChanged(actual)
            now = whole_milliseconds(self._clock())
            cancelled = await delete_hook(db, hook, now)
            await self._record(db, actor, hook, request, operation_id, now,
                               {"cancelled": cancelled, "deleted_at_ms": _ms(now)})
        return DeletionReceipt(str(hook.id), cancelled, now, False)

    @staticmethod
    def _hook_uuid(hook_id: UUID | str) -> UUID:
        uuid = as_uuid(hook_id)
        if uuid is None:
            raise HookNotFound(str(hook_id))
        return uuid

    async def _locked(
        self, db: AsyncSession, actor: DeviceActor, request: _Request, operation_id: str,
    ) -> tuple[HostedWebhookHook, Operation | None]:
        """Lock the hook (deleted or not) in this pairing, then find a prior outcome
        for this operation id. A live hook is required only to act anew."""
        pairing = await actor.pairing(db)
        hook = await db.scalar(select(HostedWebhookHook).where(
            HostedWebhookHook.id == request.hook_id, actor.pinned_hooks(pairing),
        ).with_for_update())
        prior = await _prior(db, actor, pairing, operation_id)
        if prior is not None:
            if (prior.kind, prior.hook_id, prior.request) != (request.kind, request.hook_id, request.detail):
                raise OperationConflict("operation id already used for another request")
            return hook, prior
        if hook is None or hook.deleted_at is not None:
            raise HookNotFound(str(request.hook_id))
        return hook, None

    async def _record(self, db, actor, hook, request: _Request, operation_id: str, now: datetime, result: dict):
        await db.execute(delete(Operation).where(
            Operation.device_id == actor.device_id, Operation.created_at <= now - OPERATION_RETENTION,
        ))
        try:
            async with db.begin_nested():
                db.add(Operation(
                    id=uuid4(), device_id=actor.device_id, device_epoch=actor.authorization_epoch,
                    pairing_created_at=hook.pairing_created_at, operation_id=operation_id,
                    kind=request.kind, hook_id=hook.id, request=request.detail, result=result,
                    created_at=now,
                ))
        except IntegrityError:
            # Requests naming different hooks lock different rows, so a concurrent one
            # can claim this id after ``_prior`` looked. Only that is a conflict; the
            # caller's transaction then rolls back the whole change.
            if await _operation_row(db, actor, hook.pairing_created_at, operation_id) is None:
                raise
            raise OperationConflict("operation id already used for another request") from None


async def _prior(db: AsyncSession, actor: DeviceActor, pairing: CurrentPairing, operation_id: str) -> Operation | None:
    return await _operation_row(db, actor, pairing.created_at, operation_id)


async def _operation_row(
    db: AsyncSession, actor: DeviceActor, pairing_created_at: datetime, operation_id: str,
) -> Operation | None:
    return await db.scalar(select(Operation).where(
        Operation.device_id == actor.device_id,
        Operation.device_epoch == actor.authorization_epoch,
        Operation.pairing_created_at == pairing_created_at,
        Operation.operation_id == operation_id,
    ))


async def _open_calls(db: AsyncSession, hook: HostedWebhookHook) -> int:
    return await db.scalar(select(func.count()).select_from(HostedWebhookDelivery).where(
        HostedWebhookDelivery.hook_id == hook.id, HostedWebhookDelivery.status.in_(OPEN_STATUSES),
    ))


def _rotation_replay(prior: Operation) -> RotationReceipt:
    result = prior.result
    return RotationReceipt(
        str(prior.hook_id), result["key_version"], _from_ms(result["rotated_at_ms"]),
        _from_ms(result["previous_valid_until_ms"]), None, True,
    )
