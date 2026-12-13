"""The hosted queue for encrypted webhook calls.

The hosted side accepts a call for a registered hook, has it sealed to the hook's
device (``sealer``, supplied by the HTTP layer in #1517), and keeps only the sealed
envelope until the device takes it. Every method is one transaction: a returned
receipt means the call is durably stored.

Lifecycle of a call (states only move forward)::

    pending --mark_stored--> stored --settle--> delivered | script_failed | refused
       |                       |
       +--sweep (7 days)--> expired       (a late ``settle`` still records the outcome
       +--delete---------> cancelled       and keeps ``closed_at``/``closed_code``)

The envelope exists only while ``pending``. Rows outlive their payload as the
sender-retry dedupe record and redacted history, and are purged ``DEDUPE_RETENTION``
after their last event, never while open.

Concurrency: accept, rotate and delete lock the hook row, so a revocation or deletion
either precedes an acceptance (which is then refused) or follows it (and then covers
the accepted call). Registration locks the device row. Acks are conditional updates
scoped to the device's current pairing.
"""

from __future__ import annotations

import enum
import hashlib
import hmac
import inspect
import re
import secrets
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import datetime, timedelta
from uuid import UUID, uuid4

from sqlalchemy import and_, delete, exists, func, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from buildapp.clock import utc_now
from buildapp.token_hash import token_hash
from buildapp.webhook_models import HostedWebhookCredential, HostedWebhookDelivery, HostedWebhookHook
from buildapp.webhook_queue_scope import (
    CLOSED_STATUSES,
    OPEN_STATUSES,
    SETTLED_STATUSES,
    Actor,
    DeviceActor,
    HookNotFound,
    OwnerActor,
    as_uuid,
    CurrentPairing,
    current_pairing,
    pairing_replaced,
    whole_milliseconds,
)
from buildapp.webhook_queue_views import CallPage, HookSummary, RecoveryPage
from buildapp import webhook_queue_views as views

__all__ = [
    "DEDUPE_RETENTION", "DELIVERY_TTL", "MAX_CREDENTIAL_OVERLAP", "MAX_ENVELOPE_BYTES",
    "AckResult", "AcceptReceipt", "AuthenticatedHook", "DeliveryBinding", "DeviceActor",
    "FinalOutcome", "HookNotFound", "HookRegistration", "IdempotencyConflict", "IncomingCall",
    "InvalidSeal", "NotAccepting", "OwnerActor", "QueueFull", "RegisteredHook", "RegistrationConflict",
    "Rotation", "SealedPayload", "SweepResult", "WebhookQueue",
]

DELIVERY_TTL = timedelta(days=7)
DEDUPE_RETENTION = timedelta(days=30)
MAX_CREDENTIAL_OVERLAP = timedelta(minutes=15)
# A 1 MiB body plus its sealed metadata.
MAX_ENVELOPE_BYTES = 1_114_112
DEFAULT_MAX_PENDING_PER_HOOK = 1000
SECRET_PREFIX = "bwh_"
MIN_FINGERPRINT_KEY_BYTES = 32

_IDENTIFIER = re.compile(r"[A-Za-z0-9._:-]{1,128}")

FAILURE_CODES = {
    "delivered": frozenset({None}),
    "script_failed": frozenset({
        "script_exit_nonzero", "script_timeout", "script_output_invalid",
        "script_setup_failed", "script_interrupted",
    }),
    "refused": frozenset({
        "target_missing", "hook_revoked", "decrypt_failed", "target_mismatch",
        "target_closed", "delivery_failed",
    }),
}


class RegistrationConflict(ValueError):
    """The registration key already names a hook with another target or revision."""


class NotAccepting(PermissionError):
    """The credential, hook or device pairing no longer accepts calls."""


class IdempotencyConflict(ValueError):
    """The sender key was already used for a different body."""


class QueueFull(RuntimeError):
    """The hook's pending backlog is at its cap; nothing is evicted to make room."""


class InvalidSeal(ValueError):
    """The sealer returned something other than an envelope for this call's binding."""


class AckResult(enum.Enum):
    APPLIED = "applied"
    ALREADY_APPLIED = "already_applied"
    REFUSED = "refused"


def require_identifier(value: str, field: str) -> None:
    if not isinstance(value, str) or not _IDENTIFIER.fullmatch(value):
        raise ValueError(f"{field} must match [A-Za-z0-9._:-]{{1,128}}")


@dataclass(frozen=True)
class HookRegistration:
    registration_key: str
    project_id: str
    target_agent_id: str
    handler_revision: str
    label: str

    def __post_init__(self) -> None:
        for field in ("registration_key", "project_id", "target_agent_id", "handler_revision"):
            require_identifier(getattr(self, field), field)
        if not isinstance(self.label, str) or not 1 <= len(self.label) <= 128 or not self.label.isprintable():
            raise ValueError("label must be 1-128 printable characters")


@dataclass(frozen=True)
class RegisteredHook:
    hook_id: str
    # The raw Build credential, shown once; None when the registration already existed.
    secret: str | None
    created: bool


@dataclass(frozen=True)
class Rotation:
    secret: str
    version: int
    previous_valid_until: datetime | None


@dataclass(frozen=True)
class AuthenticatedHook:
    hook_id: str
    credential_id: UUID


@dataclass(frozen=True)
class IncomingCall:
    """What the HTTP layer knows about a call before sealing: the sender's optional
    idempotency key, a digest of the body and its size. Neither key nor digest is
    stored; both are held only as MACs under the queue's fingerprint key."""

    sender_key: str | None
    content_digest: bytes
    body_bytes: int

    def __post_init__(self) -> None:
        if self.sender_key is not None and not (isinstance(self.sender_key, str) and 0 < len(self.sender_key) <= 256):
            raise ValueError("sender_key must be 1-256 characters")
        if not isinstance(self.content_digest, bytes) or len(self.content_digest) < 32:
            raise ValueError("content_digest must be at least 32 bytes")
        if isinstance(self.body_bytes, bool) or not isinstance(self.body_bytes, int) or self.body_bytes < 0:
            raise ValueError("body_bytes must be a non-negative integer")


@dataclass(frozen=True)
class DeliveryBinding:
    """What a sealed envelope must be bound to. #1517 adapts it to the crypto binding."""

    device_id: str
    device_epoch: int
    hook_id: str
    delivery_id: str
    handler_revision: str
    # Whole UTC milliseconds.
    received_at: datetime


@dataclass(frozen=True)
class SealedPayload:
    binding: DeliveryBinding
    envelope: bytes
    # The recipient key the envelope was sealed to.
    key_version: int

    def is_valid_for(self, binding: DeliveryBinding) -> bool:
        return (
            self.binding == binding
            and isinstance(self.envelope, bytes)
            and 0 < len(self.envelope) <= MAX_ENVELOPE_BYTES
            and type(self.key_version) is int
            and self.key_version >= 0
        )


Sealer = Callable[[DeliveryBinding], SealedPayload | Awaitable[SealedPayload]]
TransactionSealer = Callable[[AsyncSession, DeliveryBinding], SealedPayload | Awaitable[SealedPayload]]


@dataclass(frozen=True)
class AcceptReceipt:
    delivery_id: str
    received_at: datetime
    duplicate: bool


@dataclass(frozen=True)
class FinalOutcome:
    status: str
    code: str | None = None

    def __post_init__(self) -> None:
        if self.code not in FAILURE_CODES.get(self.status, ()):
            raise ValueError(f"{self.status!r} cannot carry code {self.code!r}")


@dataclass(frozen=True)
class SweepResult:
    expired: int
    purged: int
    hooks_removed: int
    pairing_replaced: int = 0


@dataclass(frozen=True)
class _CallMacs:
    sender_key: bytes | None
    content: bytes


def _new_secret() -> str:
    return SECRET_PREFIX + secrets.token_urlsafe(32)


def _new_credential(hook_id: UUID, version: int, secret: str, now: datetime) -> HostedWebhookCredential:
    return HostedWebhookCredential(
        id=uuid4(), hook_id=hook_id, version=version, secret_hash=token_hash(secret), created_at=now,
    )


def _credential_is_valid(now: datetime):
    return and_(
        HostedWebhookCredential.revoked_at.is_(None),
        or_(HostedWebhookCredential.expires_at.is_(None), HostedWebhookCredential.expires_at > now),
    )


def _overlap_until(overlap: timedelta | None, now: datetime) -> datetime | None:
    if overlap is None:
        return None
    if not timedelta(0) < overlap <= MAX_CREDENTIAL_OVERLAP:
        raise ValueError(f"overlap must be positive and at most {MAX_CREDENTIAL_OVERLAP}")
    return now + overlap


def _same_target(hook: HostedWebhookHook, request: HookRegistration) -> bool:
    return (hook.project_id, hook.target_agent_id, hook.handler_revision) == (
        request.project_id, request.target_agent_id, request.handler_revision,
    )


async def rotate_credentials(
    db: AsyncSession, hook: HostedWebhookHook, previous_valid_until: datetime | None, now: datetime,
) -> Rotation:
    """Issue the next credential for a hook the caller holds locked. The newest previous
    one stays valid until ``previous_valid_until`` (or is revoked now when None); older
    ones are revoked now."""
    current = await db.scalar(
        select(HostedWebhookCredential).where(HostedWebhookCredential.hook_id == hook.id)
        .order_by(HostedWebhookCredential.version.desc()).limit(1)
    )
    await db.execute(update(HostedWebhookCredential).where(
        HostedWebhookCredential.hook_id == hook.id, HostedWebhookCredential.revoked_at.is_(None),
        HostedWebhookCredential.id != current.id,
    ).values(revoked_at=now))
    if previous_valid_until is None:
        current.revoked_at = now
    else:
        current.expires_at = previous_valid_until
    secret = _new_secret()
    db.add(_new_credential(hook.id, current.version + 1, secret, now))
    return Rotation(secret, current.version + 1, previous_valid_until)


async def delete_hook(db: AsyncSession, hook: HostedWebhookHook, now: datetime) -> int:
    """Delete a hook the caller holds locked: revoke its credentials and cancel its
    open calls, purging their envelopes. Returns how many calls were cancelled."""
    hook.deleted_at = now
    await db.execute(update(HostedWebhookCredential).where(
        HostedWebhookCredential.hook_id == hook.id, HostedWebhookCredential.revoked_at.is_(None),
    ).values(revoked_at=now))
    cancelled = await db.execute(update(HostedWebhookDelivery).where(
        HostedWebhookDelivery.hook_id == hook.id, HostedWebhookDelivery.status.in_(OPEN_STATUSES),
    ).values(status="cancelled", closed_at=now, closed_code="hook_revoked", envelope=None))
    return cancelled.rowcount


class WebhookQueue:
    def __init__(
        self,
        sessions: async_sessionmaker[AsyncSession],
        fingerprint_key: bytes,
        *,
        clock: Callable[[], datetime] = utc_now,
        max_pending_per_hook: int = DEFAULT_MAX_PENDING_PER_HOOK,
    ):
        if not isinstance(fingerprint_key, bytes) or len(fingerprint_key) < MIN_FINGERPRINT_KEY_BYTES:
            raise ValueError(f"fingerprint_key must be at least {MIN_FINGERPRINT_KEY_BYTES} bytes")
        self._sessions = sessions
        self._fingerprint_key = fingerprint_key
        self._clock = clock
        self._max_pending = max_pending_per_hook

    # Registration and credentials

    async def register(self, actor: DeviceActor, request: HookRegistration) -> RegisteredHook:
        """Create a hook pinned to this pairing, or return the existing one for a
        repeated registration key (without a second secret). A key whose hook was
        deleted stays used while the deleted hook is kept."""
        async with self._sessions.begin() as db:
            pairing = await actor.pairing(db, exclusive=True)
            existing = await db.scalar(select(HostedWebhookHook).where(
                actor.pinned_hooks(pairing),
                HostedWebhookHook.registration_key == request.registration_key,
            ).order_by(HostedWebhookHook.deleted_at.is_not(None)).limit(1))
            if existing is not None:
                return self._repeated(existing, request)
            return await self._create_hook(db, actor, pairing, request)

    @staticmethod
    def _repeated(hook: HostedWebhookHook, request: HookRegistration) -> RegisteredHook:
        # A retry that arrives after the hook was deleted must not bring it back.
        if hook.deleted_at is not None:
            raise RegistrationConflict("registration key names a deleted hook")
        if not _same_target(hook, request):
            raise RegistrationConflict("registration key already names another target")
        return RegisteredHook(str(hook.id), None, False)

    async def _create_hook(
        self, db: AsyncSession, actor: DeviceActor, pairing: CurrentPairing, request: HookRegistration,
    ) -> RegisteredHook:
        now = self._clock()
        hook = HostedWebhookHook(
            id=uuid4(), owner_user_id=pairing.owner_user_id, device_id=actor.device_id,
            device_epoch=actor.authorization_epoch, pairing_created_at=pairing.created_at,
            registration_key=request.registration_key,
            label=request.label, project_id=request.project_id,
            target_agent_id=request.target_agent_id, handler_revision=request.handler_revision,
            created_at=now,
        )
        db.add(hook)
        # No ORM relationship orders these inserts, so the hook goes first.
        await db.flush()
        secret = _new_secret()
        db.add(_new_credential(hook.id, 1, secret, now))
        return RegisteredHook(str(hook.id), secret, True)

    async def rotate(self, actor: Actor, hook_id: UUID | str, overlap: timedelta | None) -> Rotation:
        """Issue a new credential. With ``overlap`` (more than zero, at most
        ``MAX_CREDENTIAL_OVERLAP``) the newest previous credential stays valid for that
        long; pass ``None`` to revoke it now. Older ones are revoked now. Accepted calls
        are kept either way."""
        now = self._clock()
        previous_valid_until = _overlap_until(overlap, now)
        async with self._sessions.begin() as db:
            hook = await self._live_hook(db, actor, hook_id)
            return await rotate_credentials(db, hook, previous_valid_until, now)

    @property
    def sessions(self) -> async_sessionmaker[AsyncSession]:
        return self._sessions

    @property
    def clock(self) -> Callable[[], datetime]:
        return self._clock

    def derived_key(self, purpose: bytes) -> bytes:
        """A key for another use of the deployed fingerprint key, separate from the call
        MACs (whose inputs start ``sender\0`` or ``content\0``)."""
        return hmac.new(self._fingerprint_key, b"derive\0" + purpose, hashlib.sha256).digest()

    async def authenticate(self, secret: str) -> AuthenticatedHook | None:
        if not isinstance(secret, str) or not secret.startswith(SECRET_PREFIX):
            return None
        async with self._sessions() as db:
            row = (await db.execute(
                select(HostedWebhookCredential.hook_id, HostedWebhookCredential.id)
                .join(HostedWebhookHook, HostedWebhookHook.id == HostedWebhookCredential.hook_id)
                .where(
                    HostedWebhookCredential.secret_hash == token_hash(secret),
                    _credential_is_valid(self._clock()), HostedWebhookHook.deleted_at.is_(None),
                )
            )).first()
        return None if row is None else AuthenticatedHook(str(row.hook_id), row.id)

    async def delete(self, actor: Actor, hook_id: UUID | str) -> int:
        """Delete a hook: revoke its credentials and cancel its open calls (purging any
        envelope). Returns how many calls were cancelled."""
        async with self._sessions.begin() as db:
            hook = await self._live_hook(db, actor, hook_id)
            return await delete_hook(db, hook, self._clock())

    async def _live_hook(self, db: AsyncSession, actor: Actor, hook_id: UUID | str) -> HostedWebhookHook:
        hook = await db.scalar(select(HostedWebhookHook).where(
            HostedWebhookHook.id == as_uuid(hook_id), HostedWebhookHook.deleted_at.is_(None), await actor.hook_scope(db),
        ).with_for_update())
        if hook is None:
            raise HookNotFound(str(hook_id))
        return hook

    # Acceptance

    async def accept(self, credential: AuthenticatedHook, call: IncomingCall, sealer: Sealer) -> AcceptReceipt:
        """Store one call sealed for the hook's device. A retry with the same sender key
        and body returns the original receipt, even after the payload was purged."""
        return await self.accept_sealing_in_transaction(credential, call, lambda _db, binding: sealer(binding))

    async def accept_sealing_in_transaction(
        self, credential: AuthenticatedHook, call: IncomingCall, sealer: TransactionSealer,
    ) -> AcceptReceipt:
        """``accept``, with the sealer reading inside the acceptance transaction while the
        hook is locked and the device row held shared, so a key withdrawal or pairing
        change committed first is always seen."""
        async with self._sessions.begin() as db:
            hook = await self._accepting_hook(db, credential)
            macs = self._macs(hook.id, call)
            duplicate = await self._duplicate(db, hook.id, macs)
            if duplicate is not None:
                return duplicate
            await self._require_room(db, hook.id)
            delivery = await self._sealed_delivery(db, hook, call, macs, sealer)
            db.add(delivery)
        return AcceptReceipt(str(delivery.id), delivery.received_at, False)

    async def _accepting_hook(self, db: AsyncSession, credential: AuthenticatedHook) -> HostedWebhookHook:
        hook = await db.scalar(select(HostedWebhookHook).where(
            HostedWebhookHook.id == as_uuid(credential.hook_id), HostedWebhookHook.deleted_at.is_(None),
        ).with_for_update())
        if hook is None or not await self._accepts(db, hook, credential.credential_id):
            raise NotAccepting("hook is not accepting calls")
        return hook

    async def _accepts(self, db: AsyncSession, hook: HostedWebhookHook, credential_id: UUID) -> bool:
        valid = await db.scalar(select(HostedWebhookCredential.id).where(
            HostedWebhookCredential.id == credential_id, HostedWebhookCredential.hook_id == hook.id,
            _credential_is_valid(self._clock()),
        ))
        pairing = await current_pairing(db, hook.device_id, hook.device_epoch)
        return valid is not None and pairing is not None and pairing.holds(hook)

    def _mac(self, purpose: bytes, hook_id: UUID, value: bytes) -> bytes:
        return hmac.new(self._fingerprint_key, purpose + b"\0" + hook_id.bytes + value, hashlib.sha256).digest()

    def _macs(self, hook_id: UUID, call: IncomingCall) -> _CallMacs:
        sender = None if call.sender_key is None else self._mac(b"sender", hook_id, call.sender_key.encode())
        return _CallMacs(sender, self._mac(b"content", hook_id, call.content_digest))

    @staticmethod
    async def _duplicate(db: AsyncSession, hook_id: UUID, macs: _CallMacs) -> AcceptReceipt | None:
        if macs.sender_key is None:
            return None
        original = await db.scalar(select(HostedWebhookDelivery).where(
            HostedWebhookDelivery.hook_id == hook_id, HostedWebhookDelivery.sender_key_mac == macs.sender_key,
        ))
        if original is None:
            return None
        if not hmac.compare_digest(original.content_mac, macs.content):
            raise IdempotencyConflict("sender key reused for a different body")
        return AcceptReceipt(str(original.id), original.received_at, True)

    async def _require_room(self, db: AsyncSession, hook_id: UUID) -> None:
        pending = await db.scalar(select(func.count()).select_from(HostedWebhookDelivery).where(
            HostedWebhookDelivery.hook_id == hook_id, HostedWebhookDelivery.status == "pending",
        ))
        if pending >= self._max_pending:
            raise QueueFull("hook backlog is full")

    async def _sealed_delivery(
        self, db: AsyncSession, hook: HostedWebhookHook, call: IncomingCall, macs: _CallMacs,
        sealer: TransactionSealer,
    ) -> HostedWebhookDelivery:
        delivery_id = uuid4()
        received_at = whole_milliseconds(self._clock())
        binding = DeliveryBinding(
            device_id=str(hook.device_id), device_epoch=hook.device_epoch, hook_id=str(hook.id),
            delivery_id=str(delivery_id), handler_revision=hook.handler_revision, received_at=received_at,
        )
        sealed = sealer(db, binding)
        if inspect.isawaitable(sealed):
            sealed = await sealed
        if not isinstance(sealed, SealedPayload) or not sealed.is_valid_for(binding):
            raise InvalidSeal("sealer did not return an envelope for this binding")
        return HostedWebhookDelivery(
            id=delivery_id, hook_id=hook.id, device_id=hook.device_id, device_epoch=hook.device_epoch,
            pairing_created_at=hook.pairing_created_at,
            handler_revision=hook.handler_revision, sender_key_mac=macs.sender_key,
            content_mac=macs.content, envelope=sealed.envelope, key_version=sealed.key_version,
            body_bytes=call.body_bytes, received_at=received_at, expires_at=received_at + DELIVERY_TTL,
            status="pending",
        )

    # Recovery and acknowledgement (device, current pairing only)

    async def recover(self, actor: DeviceActor, after: str | None = None, limit: int = 100) -> RecoveryPage:
        async with self._sessions() as db:
            return await views.recover(db, actor, self._clock(), after, limit)

    async def mark_stored(self, actor: DeviceActor, delivery_id: str) -> AckResult:
        """The bridge holds the call durably: stop expiry and purge the envelope."""
        now = self._clock()
        return await self._acknowledge(
            actor, delivery_id, ("pending",),
            dict(status="stored", stored_at=now, envelope=None),
            lambda row: row.status == "stored" or row.status in SETTLED_STATUSES,
        )

    async def settle(self, actor: DeviceActor, delivery_id: str, outcome: FinalOutcome) -> AckResult:
        """Record the device's final outcome. It applies after expiry or cancellation
        too, keeping the closure's time and code beside it."""
        now = self._clock()
        return await self._acknowledge(
            actor, delivery_id, OPEN_STATUSES + CLOSED_STATUSES,
            dict(status=outcome.status, failure_code=outcome.code, settled_at=now, envelope=None),
            lambda row: (row.status, row.failure_code) == (outcome.status, outcome.code),
        )

    async def _acknowledge(
        self, actor: DeviceActor, delivery_id: str, from_statuses: tuple[str, ...],
        values: dict, already: Callable[[HostedWebhookDelivery], bool],
    ) -> AckResult:
        row_id = as_uuid(delivery_id)
        async with self._sessions.begin() as db:
            pairing = None if row_id is None else await actor.current(db)
            if pairing is None:
                return AckResult.REFUSED
            mine = and_(HostedWebhookDelivery.id == row_id, actor.delivery_scope(pairing))
            moved = await db.execute(
                update(HostedWebhookDelivery).where(mine, HostedWebhookDelivery.status.in_(from_statuses)).values(**values)
            )
            if moved.rowcount:
                return AckResult.APPLIED
            row = await db.scalar(select(HostedWebhookDelivery).where(mine))
        return AckResult.ALREADY_APPLIED if row is not None and already(row) else AckResult.REFUSED

    # Retention

    async def sweep(self) -> SweepResult:
        """Expire pending calls past their window, cancel open calls whose pairing was
        replaced (no device can finish them any more), purge finished rows whose last
        event is older than ``DEDUPE_RETENTION``, and remove deleted hooks with no calls left."""
        now = self._clock()
        cutoff = now - DEDUPE_RETENTION
        async with self._sessions.begin() as db:
            expired = await db.execute(update(HostedWebhookDelivery).where(
                HostedWebhookDelivery.status == "pending", HostedWebhookDelivery.expires_at <= now,
            ).values(status="expired", closed_at=now, closed_code="retention_elapsed", envelope=None))
            stranded = await db.execute(update(HostedWebhookDelivery).where(
                HostedWebhookDelivery.status.in_(OPEN_STATUSES),
                HostedWebhookDelivery.hook_id.in_(select(HostedWebhookHook.id).where(pairing_replaced())),
            ).values(status="cancelled", closed_at=now, closed_code="pairing_replaced", envelope=None))
            purged = await db.execute(delete(HostedWebhookDelivery).where(
                HostedWebhookDelivery.status.in_(CLOSED_STATUSES + SETTLED_STATUSES),
                HostedWebhookDelivery.received_at <= cutoff,
                or_(HostedWebhookDelivery.closed_at.is_(None), HostedWebhookDelivery.closed_at <= cutoff),
                or_(HostedWebhookDelivery.settled_at.is_(None), HostedWebhookDelivery.settled_at <= cutoff),
            ))
            removed = await self._remove_emptied_hooks(db)
        return SweepResult(expired.rowcount, purged.rowcount, removed, stranded.rowcount)

    @staticmethod
    async def _remove_emptied_hooks(db: AsyncSession) -> int:
        emptied = list(await db.scalars(select(HostedWebhookHook.id).where(
            HostedWebhookHook.deleted_at.is_not(None),
            ~exists().where(HostedWebhookDelivery.hook_id == HostedWebhookHook.id),
        ).with_for_update()))
        if emptied:
            await db.execute(delete(HostedWebhookCredential).where(HostedWebhookCredential.hook_id.in_(emptied)))
            await db.execute(delete(HostedWebhookHook).where(HostedWebhookHook.id.in_(emptied)))
        return len(emptied)

    # Redacted views

    async def hooks(self, actor: Actor, project_id: str | None = None) -> list[HookSummary]:
        async with self._sessions() as db:
            return await views.hooks(db, actor, self._clock(), project_id)

    async def calls(self, actor: Actor, hook_id: UUID | str, after: str | None = None, limit: int = 50) -> CallPage:
        async with self._sessions() as db:
            return await views.calls(db, actor, hook_id, after, limit)
