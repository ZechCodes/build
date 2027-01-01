"""Separate, revocable HTTP authority; none of these credentials authorizes relay."""

from datetime import datetime
from uuid import UUID

from advanced_alchemy.types import DateTimeUTC
from sqlalchemy import BigInteger, Boolean, ForeignKey, Index, Integer, String, UniqueConstraint, text
from sqlalchemy.orm import Mapped, mapped_column
from skrift.db.base import Base


class EndpointFields:
    user_id: Mapped[UUID] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), index=True
    )
    origin: Mapped[str] = mapped_column(String(2048))
    identity_fingerprint: Mapped[str] = mapped_column(String(64))
    endpoint_epoch: Mapped[str] = mapped_column(String(128))
    authorization_epoch: Mapped[int] = mapped_column(Integer)
    enabled: Mapped[bool] = mapped_column(Boolean)
    direct_binding: Mapped[str | None] = mapped_column(String(64))


class BridgeHttpEndpoint(EndpointFields, Base):
    """One legacy/hosted slot. Old issuers must still see at most one row."""

    __tablename__ = "bridge_http_endpoints"
    device_id: Mapped[UUID] = mapped_column(
        ForeignKey("devices.id", ondelete="CASCADE"), unique=True
    )
    assignment_generation: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    option_id = None


class BridgeHttpOption(EndpointFields, Base):
    """Additional bridge-owned listeners. Disabled rows retain their CAS predecessor."""

    __tablename__ = "bridge_http_options"
    device_id: Mapped[UUID] = mapped_column(ForeignKey("devices.id", ondelete="CASCADE"))
    option_id: Mapped[str] = mapped_column(String(36))
    assignment_generation = None
    __table_args__ = (
        UniqueConstraint("device_id", "option_id", name="uq_bridge_http_option_pairing"),
        Index("uq_bridge_http_active_origin", "device_id", "origin", unique=True,
              postgresql_where=text("enabled IS TRUE"), sqlite_where=text("enabled IS TRUE")),
    )


class BridgeHttpChallenge(Base):
    __tablename__ = "bridge_http_challenges"
    option_id: Mapped[str | None] = mapped_column(String(36))
    endpoint_epoch: Mapped[str | None] = mapped_column(String(128))
    pairing_generation: Mapped[str | None] = mapped_column(String(64))
    purpose: Mapped[str] = mapped_column(String(32))
    device_id: Mapped[UUID | None] = mapped_column(
        ForeignKey("devices.id", ondelete="CASCADE"), nullable=True, index=True
    )
    user_id: Mapped[UUID | None] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), nullable=True, index=True
    )
    client_binding: Mapped[str | None] = mapped_column(String(128), nullable=True)
    origin: Mapped[str | None] = mapped_column(String(2048), nullable=True)
    nonce: Mapped[str] = mapped_column(String(128))
    nonce_hash: Mapped[str] = mapped_column(String(64))
    expires_at: Mapped[datetime] = mapped_column(DateTimeUTC(timezone=True), index=True)
    consumed_at: Mapped[datetime | None] = mapped_column(
        DateTimeUTC(timezone=True), nullable=True
    )


class BridgeHttpFamily(Base):
    __tablename__ = "bridge_http_families"
    option_id: Mapped[str | None] = mapped_column(String(36))
    issuer: Mapped[str] = mapped_column(String(2048))
    user_id: Mapped[UUID] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), index=True
    )
    device_id: Mapped[UUID] = mapped_column(
        ForeignKey("devices.id", ondelete="CASCADE"), index=True
    )
    client_binding: Mapped[str] = mapped_column(String(128))
    origin: Mapped[str] = mapped_column(String(2048))
    endpoint_epoch: Mapped[str] = mapped_column(String(128))
    authorization_epoch: Mapped[int] = mapped_column(Integer)
    scope: Mapped[str] = mapped_column(String(128))
    parent_jti: Mapped[str | None] = mapped_column(String(128), nullable=True)
    parent_expires_at: Mapped[datetime | None] = mapped_column(
        DateTimeUTC(timezone=True), nullable=True
    )
    revoked_at: Mapped[datetime | None] = mapped_column(
        DateTimeUTC(timezone=True), nullable=True
    )


class BridgeHttpToken(Base):
    __tablename__ = "bridge_http_tokens"
    family_id: Mapped[UUID] = mapped_column(
        ForeignKey("bridge_http_families.id", ondelete="CASCADE"), index=True
    )
    token_hash: Mapped[str] = mapped_column(String(64), unique=True, index=True)
    expires_at: Mapped[datetime] = mapped_column(DateTimeUTC(timezone=True), index=True)


class BridgeHttpReplay(Base):
    __tablename__ = "bridge_http_replays"
    __table_args__ = (
        UniqueConstraint("device_id", "jti", name="uq_bridge_http_device_jti"),
    )
    device_id: Mapped[UUID] = mapped_column(
        ForeignKey("devices.id", ondelete="CASCADE"), index=True
    )
    jti: Mapped[str] = mapped_column(String(128))
    expires_at: Mapped[datetime] = mapped_column(DateTimeUTC(timezone=True), index=True)


class BridgeHttpClient(Base):
    """Logout tombstones prevent old signed browser cookies reminting authority."""

    __tablename__ = "bridge_http_clients"
    __table_args__ = (
        UniqueConstraint(
            "user_id", "binding_hash", name="uq_bridge_http_client_binding"
        ),
    )
    user_id: Mapped[UUID] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), index=True
    )
    binding_hash: Mapped[str] = mapped_column(String(64))
    revoked_at: Mapped[datetime | None] = mapped_column(
        DateTimeUTC(timezone=True), nullable=True
    )
