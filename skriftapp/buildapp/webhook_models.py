"""Hosted rows for encrypted webhook delivery: hooks, their Build credentials and the
calls accepted for them.

The hosted side never holds plaintext. A delivery row carries the sealed envelope
(opaque bytes) until the target device settles it or it expires, then the envelope is
purged and the row stays as the sender-retry dedupe record and redacted outcome.
Sender keys and content digests are stored only as keyed MACs (``webhook_queue``).
"""

from datetime import datetime
from uuid import UUID

from advanced_alchemy.types import DateTimeUTC, GUID
from skrift.db.base import Base
from sqlalchemy import (
    CheckConstraint,
    ForeignKey,
    Index,
    Integer,
    LargeBinary,
    String,
    UniqueConstraint,
    text,
)
from sqlalchemy.orm import Mapped, mapped_column

# Calls only move forward through this order (see ``webhook_queue``).
DELIVERY_STATUSES = (
    "pending", "stored", "expired", "cancelled", "delivered", "script_failed", "refused",
)


@Base.registry.mapped
class HostedWebhookHook:
    """One registered hook. Its target and handler revision never change; a new
    target is a new hook. ``device_epoch`` and ``pairing_created_at`` (the device
    row's ``created_at``) pin the pairing it was registered under: the epoch alone
    starts over at 0 when a deleted device id registers again, the pair never repeats.
    A re-paired or re-created device never receives the previous pairing's calls."""

    __tablename__ = "hosted_webhook_hooks"
    __table_args__ = (
        # One live hook per registration key and pairing; a deleted hook frees its key.
        Index(
            "uq_hosted_webhook_hooks_registration",
            "device_id", "device_epoch", "pairing_created_at", "registration_key",
            unique=True,
            postgresql_where=text("deleted_at IS NULL"),
            sqlite_where=text("deleted_at IS NULL"),
        ),
    )

    id: Mapped[UUID] = mapped_column(GUID(length=16), primary_key=True)
    owner_user_id: Mapped[UUID] = mapped_column(GUID(length=16))
    device_id: Mapped[UUID] = mapped_column(GUID(length=16), index=True)
    device_epoch: Mapped[int] = mapped_column(Integer)
    pairing_created_at: Mapped[datetime] = mapped_column(DateTimeUTC(timezone=True))
    registration_key: Mapped[str] = mapped_column(String(128))
    label: Mapped[str] = mapped_column(String(128))
    project_id: Mapped[str] = mapped_column(String(128))
    target_agent_id: Mapped[str] = mapped_column(String(128))
    handler_revision: Mapped[str] = mapped_column(String(128))
    created_at: Mapped[datetime] = mapped_column(DateTimeUTC(timezone=True))
    deleted_at: Mapped[datetime | None] = mapped_column(DateTimeUTC(timezone=True))


@Base.registry.mapped
class HostedWebhookCredential:
    """A Build credential for one hook, held only as the SHA-256 of the raw secret."""

    __tablename__ = "hosted_webhook_credentials"
    __table_args__ = (UniqueConstraint("hook_id", "version", name="uq_hosted_webhook_credentials_version"),)

    id: Mapped[UUID] = mapped_column(GUID(length=16), primary_key=True)
    hook_id: Mapped[UUID] = mapped_column(
        ForeignKey("hosted_webhook_hooks.id", ondelete="CASCADE"), index=True,
    )
    version: Mapped[int] = mapped_column(Integer)
    secret_hash: Mapped[str] = mapped_column(String(64), unique=True)
    created_at: Mapped[datetime] = mapped_column(DateTimeUTC(timezone=True))
    expires_at: Mapped[datetime | None] = mapped_column(DateTimeUTC(timezone=True))
    revoked_at: Mapped[datetime | None] = mapped_column(DateTimeUTC(timezone=True))


@Base.registry.mapped
class HostedWebhookDelivery:
    """One accepted call. ``device_id``, ``device_epoch``, ``pairing_created_at`` and
    ``handler_revision`` are copied from the hook at acceptance; all but
    ``pairing_created_at`` are part of the sealed binding."""

    __tablename__ = "hosted_webhook_deliveries"
    __table_args__ = (
        UniqueConstraint("hook_id", "sender_key_mac", name="uq_hosted_webhook_deliveries_sender_key"),
        CheckConstraint(f"status IN {DELIVERY_STATUSES!r}", name="known_status"),
        CheckConstraint(
            "(status IN ('delivered', 'script_failed', 'refused')) = (settled_at IS NOT NULL)",
            name="settled_has_time",
        ),
        CheckConstraint(
            "status NOT IN ('pending', 'stored') OR closed_at IS NULL", name="open_is_unclosed",
        ),
        CheckConstraint(
            "status NOT IN ('expired', 'cancelled') OR closed_at IS NOT NULL", name="closed_has_time",
        ),
        CheckConstraint(
            "(status = 'pending') = (envelope IS NOT NULL)", name="only_pending_is_sealed",
        ),
        CheckConstraint("status != 'stored' OR stored_at IS NOT NULL", name="stored_has_time"),
        Index("ix_hosted_webhook_deliveries_recovery", "device_id", "status", "received_at", "id"),
        Index("ix_hosted_webhook_deliveries_hook_status", "hook_id", "status", "received_at"),
    )

    id: Mapped[UUID] = mapped_column(GUID(length=16), primary_key=True)
    hook_id: Mapped[UUID] = mapped_column(ForeignKey("hosted_webhook_hooks.id", ondelete="CASCADE"))
    device_id: Mapped[UUID] = mapped_column(GUID(length=16))
    device_epoch: Mapped[int] = mapped_column(Integer)
    pairing_created_at: Mapped[datetime] = mapped_column(DateTimeUTC(timezone=True))
    handler_revision: Mapped[str] = mapped_column(String(128))
    sender_key_mac: Mapped[bytes | None] = mapped_column(LargeBinary(32))
    content_mac: Mapped[bytes] = mapped_column(LargeBinary(32))
    envelope: Mapped[bytes | None] = mapped_column(LargeBinary)
    key_version: Mapped[int] = mapped_column(Integer)
    body_bytes: Mapped[int] = mapped_column(Integer)
    received_at: Mapped[datetime] = mapped_column(DateTimeUTC(timezone=True))
    expires_at: Mapped[datetime] = mapped_column(DateTimeUTC(timezone=True))
    status: Mapped[str] = mapped_column(String(16))
    stored_at: Mapped[datetime | None] = mapped_column(DateTimeUTC(timezone=True))
    # Hosted closure (expiry or cancellation). Kept when a late device outcome
    # settles the call, so history shows both events.
    closed_at: Mapped[datetime | None] = mapped_column(DateTimeUTC(timezone=True))
    closed_code: Mapped[str | None] = mapped_column(String(32))
    # The device's final outcome.
    failure_code: Mapped[str | None] = mapped_column(String(32))
    settled_at: Mapped[datetime | None] = mapped_column(DateTimeUTC(timezone=True))
