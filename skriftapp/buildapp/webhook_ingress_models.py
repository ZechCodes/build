"""Hosted rows behind the device webhook API: the recipient keys calls are sealed to,
and the outcomes of device lifecycle operations kept for retries.

Both are scoped to one pairing (``device_id``, ``device_epoch``, ``pairing_created_at``),
the same triple hooks carry: a re-paired or re-created device starts with neither.
No row holds a secret; a public key is public and an operation result never carries
the one-time hook secret."""

from datetime import datetime
from typing import Any
from uuid import UUID

from advanced_alchemy.types import DateTimeUTC, GUID
from skrift.db.base import Base
from sqlalchemy import JSON, BigInteger, CheckConstraint, Integer, String, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

RETIRED_CODES = ("superseded", "withdrawn")
OPERATION_KINDS = ("rotate", "delete")


@Base.registry.mapped
class HostedWebhookRecipientKey:
    """One X25519 public key a device registered, signed by its paired identity.
    At most one per pairing is unretired; a retired key never becomes current again."""

    __tablename__ = "hosted_webhook_recipient_keys"
    __table_args__ = (
        UniqueConstraint(
            "device_id", "device_epoch", "pairing_created_at", "key_version",
            name="uq_hosted_webhook_recipient_keys_version",
        ),
        CheckConstraint("key_version >= 1", name="key_version_positive"),
        CheckConstraint(
            "(retired_at IS NULL AND retired_code IS NULL) OR "
            "(retired_at IS NOT NULL AND retired_code IN ('superseded', 'withdrawn'))",
            name="retirement",
        ),
    )

    id: Mapped[UUID] = mapped_column(GUID(length=16), primary_key=True)
    device_id: Mapped[UUID] = mapped_column(GUID(length=16), index=True)
    device_epoch: Mapped[int] = mapped_column(Integer)
    pairing_created_at: Mapped[datetime] = mapped_column(DateTimeUTC(timezone=True))
    key_version: Mapped[int] = mapped_column(BigInteger)
    public_key: Mapped[str] = mapped_column(String(43))
    created_at_ms: Mapped[int] = mapped_column(BigInteger)
    signature: Mapped[str] = mapped_column(String(128))
    registered_at: Mapped[datetime] = mapped_column(DateTimeUTC(timezone=True))
    retired_at: Mapped[datetime | None] = mapped_column(DateTimeUTC(timezone=True))
    retired_code: Mapped[str | None] = mapped_column(String(16))


@Base.registry.mapped
class HostedWebhookOperation:
    """The committed outcome of one device lifecycle operation, by the device's own
    operation id, so a retry after a lost reply returns it instead of acting twice."""

    __tablename__ = "hosted_webhook_operations"
    __table_args__ = (
        UniqueConstraint(
            "device_id", "device_epoch", "pairing_created_at", "operation_id",
            name="uq_hosted_webhook_operations_operation",
        ),
        CheckConstraint("kind IN ('rotate', 'delete')", name="kind"),
    )

    id: Mapped[UUID] = mapped_column(GUID(length=16), primary_key=True)
    device_id: Mapped[UUID] = mapped_column(GUID(length=16), index=True)
    device_epoch: Mapped[int] = mapped_column(Integer)
    pairing_created_at: Mapped[datetime] = mapped_column(DateTimeUTC(timezone=True))
    operation_id: Mapped[str] = mapped_column(String(128))
    kind: Mapped[str] = mapped_column(String(16))
    hook_id: Mapped[UUID] = mapped_column(GUID(length=16))
    request: Mapped[str] = mapped_column(String(64))
    result: Mapped[dict[str, Any]] = mapped_column(JSON)
    created_at: Mapped[datetime] = mapped_column(DateTimeUTC(timezone=True), index=True)
