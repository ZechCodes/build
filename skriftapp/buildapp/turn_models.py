"""Private issuer mapping and replaceable five-minute TURN egress estimates."""

from datetime import datetime
from uuid import UUID

from advanced_alchemy.types import DateTimeUTC, GUID
from skrift.db.base import Base
from sqlalchemy import JSON, BigInteger, ForeignKey, Integer, String, TypeDecorator, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column


@Base.registry.mapped
class TurnTag:
    __tablename__ = "turn_tags"

    environment: Mapped[str] = mapped_column(String(8), primary_key=True)
    user_id: Mapped[UUID] = mapped_column(
        GUID(length=16), ForeignKey("users.id", ondelete="CASCADE"), primary_key=True,
    )
    tag: Mapped[str] = mapped_column(String(32), unique=True)


# Reserved local series, disjoint from the random hex identifiers.
PROVIDER = "*"
UNTAGGED = ""
UNKNOWN = "?"


@Base.registry.mapped
class TurnBucket:
    __tablename__ = "turn_buckets"

    environment: Mapped[str] = mapped_column(String(8), primary_key=True)
    bucket: Mapped[datetime] = mapped_column(DateTimeUTC(timezone=True), primary_key=True)
    key_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    # Deleting the account erases the mapping. Its usage then counts as unknown.
    tag: Mapped[str] = mapped_column(String(32), primary_key=True)
    egress_bytes: Mapped[int] = mapped_column(BigInteger)
    polled_at: Mapped[datetime] = mapped_column(DateTimeUTC(timezone=True))
    delay_seconds: Mapped[int | None] = mapped_column(Integer)


class _Username(str):
    def __repr__(self):
        return "<private TURN username>"


class _PrivateText(TypeDecorator):
    """SQLAlchemy diagnostics format both parameters and returned rows with repr."""

    impl = String
    cache_ok = True

    def process_bind_param(self, value, dialect):
        return _Username(value) if value is not None else None

    def process_result_value(self, value, dialect):
        return _Username(value) if value is not None else None


@Base.registry.mapped
class TurnLogin:
    """Also the durable work queue. Never cascade away the ability to revoke."""

    __tablename__ = "turn_logins"

    id: Mapped[UUID] = mapped_column(GUID(length=16), primary_key=True)
    environment: Mapped[str] = mapped_column(String(8))
    key_id: Mapped[str] = mapped_column(String(64))
    user_id: Mapped[UUID] = mapped_column(GUID(length=16), index=True)
    device_id: Mapped[UUID | None] = mapped_column(GUID(length=16))
    pairing_created_at: Mapped[datetime | None] = mapped_column(DateTimeUTC(timezone=True))
    device_epoch: Mapped[int | None] = mapped_column(Integer)
    legacy_pairings: Mapped[list[str] | None] = mapped_column(JSON(none_as_null=True))
    binding_hash: Mapped[str] = mapped_column(String(64))
    desktop_jti: Mapped[str | None] = mapped_column(String(64))
    family_id: Mapped[str | None] = mapped_column(String(32))
    # NULL until Cloudflare replies. No password, token, or provider payload.
    username: Mapped[str | None] = mapped_column(_PrivateText(126))
    issued_at: Mapped[datetime] = mapped_column(DateTimeUTC(timezone=True))
    expires_at: Mapped[datetime] = mapped_column(DateTimeUTC(timezone=True), index=True)
    retry_at: Mapped[datetime | None] = mapped_column(DateTimeUTC(timezone=True), index=True)
    revoked_at: Mapped[datetime | None] = mapped_column(DateTimeUTC(timezone=True))


@Base.registry.mapped
class TurnDesktopSession:
    """An access token has a jti but only its sibling refresh token names the session."""

    __tablename__ = "turn_desktop_sessions"

    binding_hash: Mapped[str] = mapped_column(String(64), primary_key=True)
    user_id: Mapped[UUID] = mapped_column(GUID(length=16))
    family_id: Mapped[str] = mapped_column(String(32), index=True)
    signed_out_at: Mapped[datetime | None] = mapped_column(DateTimeUTC(timezone=True))
    expires_at: Mapped[datetime] = mapped_column(DateTimeUTC(timezone=True), index=True)


@Base.registry.mapped
class RtcSession:
    """One random handle for this pairing and sign-in, even when no TURN key exists."""

    __tablename__ = "rtc_sessions"
    __table_args__ = (
        UniqueConstraint("user_id", "environment", "device_id", "pairing_created_at",
                         "device_epoch", "binding_hash", name="uq_rtc_session_pairing"),
    )

    id: Mapped[UUID] = mapped_column(GUID(length=16), primary_key=True)
    environment: Mapped[str] = mapped_column(String(8))
    user_id: Mapped[UUID] = mapped_column(GUID(length=16))
    device_id: Mapped[UUID] = mapped_column(GUID(length=16))
    pairing_created_at: Mapped[datetime] = mapped_column(DateTimeUTC(timezone=True))
    device_epoch: Mapped[int] = mapped_column(Integer)
    binding_hash: Mapped[str] = mapped_column(String(64))
    desktop_jti: Mapped[str | None] = mapped_column(String(64))
    family_id: Mapped[str | None] = mapped_column(String(32))
