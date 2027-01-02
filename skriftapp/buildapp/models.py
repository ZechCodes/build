"""Build app database models — devices paired to user accounts, and the short-lived
tokens browsers present to the relay.

Web-push subscriptions reuse the framework table (``skrift.db.models.push_subscription``);
Build adds no push tables of its own.

Registered for Alembic via the ``models:`` key in ``app.dev.yaml`` (Skrift's
``load_model_modules`` imports it so ``Base.metadata`` sees these tables).
"""

from __future__ import annotations

from datetime import datetime
from uuid import UUID

from advanced_alchemy.types import GUID, DateTimeUTC
from sqlalchemy import BigInteger, Boolean, CheckConstraint, Column, Table, Text, ForeignKey, Integer, JSON, String, UniqueConstraint, false, true
from sqlalchemy.orm import Mapped, mapped_column

from skrift.db.base import Base

from buildapp import hosted_tunnel_models as hosted_tunnel_models
from buildapp import turn_models as turn_models
from buildapp import webhook_ingress_models as webhook_ingress_models
from buildapp import webhook_key_models as webhook_key_models
from buildapp import webhook_models as webhook_models
from buildapp.invite_kind import InviteKind
from buildapp.waitlist_address import MAX_WAITLIST_ADDRESS_LENGTH


class Device(Base):
    """A bridge (device daemon) registered to a user account.

    Created *pending* (no owner) when a bridge self-registers; bound to a user and
    ``approved`` once the human compares the fingerprint and approves. The relay reads
    ``identity_public_key_b64`` + ``approved`` + ``owner_user_id`` to authenticate the
    device's WS connection and to scope which browsers may reach it. The primary key is
    the bridge-generated ``device_id``, so it's the single identifier across api,
    relay, and bridge.
    """

    __tablename__ = "devices"

    authorization_epoch: Mapped[int] = mapped_column(Integer, default=0, server_default="0", nullable=False)
    hosted_ready_once: Mapped[bool] = mapped_column(Boolean, default=False, server_default=false())

    name: Mapped[str] = mapped_column(String(255), nullable=False)

    # Null until approved; FK so deleting a user removes their devices.
    owner_user_id: Mapped[UUID | None] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), nullable=True, index=True
    )

    # Pinned device keys (base64). Identity = Ed25519 (auth challenge), transport =
    # X25519 (clients wrap session keys to it).
    identity_public_key_b64: Mapped[str] = mapped_column(String(128), nullable=False)
    transport_public_key_b64: Mapped[str] = mapped_column(String(128), nullable=False)

    # SHA-256 hex of the pairing code while pending; cleared on approval.
    pairing_code_hash: Mapped[str | None] = mapped_column(
        String(64), index=True, nullable=True
    )

    approved: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    # Presence is derived from this stamp at read time (buildapp/presence.py).
    last_seen_at: Mapped[datetime | None] = mapped_column(
        DateTimeUTC(timezone=True), nullable=True
    )


class HostedModeReport(Base):
    """The last signed mode for a pairing, independent of its assignment."""

    __tablename__ = "hosted_mode_reports"

    device_id: Mapped[UUID] = mapped_column(
        ForeignKey("devices.id", ondelete="CASCADE"), unique=True,
    )
    owner_user_id: Mapped[UUID] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"),
    )
    pairing_created_at: Mapped[datetime] = mapped_column(DateTimeUTC(timezone=True))
    authorization_epoch: Mapped[int] = mapped_column(Integer)
    mode: Mapped[str] = mapped_column(String(8))
    hosted_capable: Mapped[bool] = mapped_column(Boolean)
    independent_rtc: Mapped[bool] = mapped_column(Boolean, default=False, server_default=false())
    explicit_setup: Mapped[bool] = mapped_column(Boolean, default=False, server_default=false())
    revision: Mapped[UUID] = mapped_column(GUID(length=16))


class EphemeralToken(Base):
    """A single-purpose, short-TTL token. Used for the browser→relay gateway handshake:
    the api mints one for a logged-in user; the relay validates it to learn the user and
    scope routing. Stored as a SHA-256 hash; the raw token is returned to the client once.
    """

    __tablename__ = "ephemeral_tokens"

    token_hash: Mapped[str] = mapped_column(
        String(64), unique=True, index=True, nullable=False
    )
    purpose: Mapped[str] = mapped_column(String(50), nullable=False)
    user_id: Mapped[UUID] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True
    )
    expires_at: Mapped[datetime] = mapped_column(
        DateTimeUTC(timezone=True), index=True, nullable=False
    )


class AnnouncedAppVersion(Base):
    """A frontend version the startup announcement has already pushed about.

    One row per announced version, newest row authoritative. Exists so a pod
    restart or scale-up serving the SAME build stays silent — the app-update
    push must fire once per deploy, not once per container start.

    Nothing writes it since #191 retired the deploy push (a push fires only
    for what adds to the unread counter); the table stays in the migration
    chain until a migration drops it.
    """

    __tablename__ = "announced_app_versions"

    version: Mapped[str] = mapped_column(String(64), unique=True, nullable=False)


class WaitlistSignup(Base):
    __tablename__ = "waitlist_signups"

    email: Mapped[str] = mapped_column(
        String(MAX_WAITLIST_ADDRESS_LENGTH), unique=True, nullable=False
    )


class Invite(Base):
    """One invitation to the alpha. Only the token hash is retained. Email-bound
    invites name their account address at issue; an open link has an empty address
    until its first redemption binds it. ``redeemed_by`` with no ``revoked_at`` IS the alpha
    membership marker — there is no separate members table, and revoking a redeemed
    invite is the operator's "remove member" action (``buildapp.alpha_membership``).
    """

    __tablename__ = "invites"
    __table_args__ = (
        CheckConstraint("kind IN ('email_bound', 'open_link')", name="invite_kind"),
        CheckConstraint(
            "email <> '' OR (kind = 'open_link' AND redeemed_at IS NULL AND redeemed_by IS NULL)",
            name="invite_address",
        ),
    )

    token_hash: Mapped[str] = mapped_column(
        String(64), unique=True, index=True, nullable=False
    )
    # Normalized by waitlist_address.normalize_waitlist_address — the same rule the
    # waitlist accepts, so an invite and a signup name one address identically.
    email: Mapped[str] = mapped_column(
        String(MAX_WAITLIST_ADDRESS_LENGTH), index=True, nullable=False
    )
    # The admin who sent it. SET NULL: deleting an operator must not delete the
    # invites they issued, nor the membership those invites carry.
    invited_by: Mapped[UUID | None] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL"), nullable=True, index=True
    )
    expires_at: Mapped[datetime] = mapped_column(
        DateTimeUTC(timezone=True), nullable=False
    )
    redeemed_by: Mapped[UUID | None] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), nullable=True, index=True
    )
    redeemed_at: Mapped[datetime | None] = mapped_column(
        DateTimeUTC(timezone=True), nullable=True
    )
    revoked_at: Mapped[datetime | None] = mapped_column(
        DateTimeUTC(timezone=True), nullable=True
    )
    kind: Mapped[str] = mapped_column(
        String(20), default=InviteKind.EMAIL_BOUND, server_default=InviteKind.EMAIL_BOUND,
        nullable=False,
    )


class AccountPolicy(Base):
    """Build's account policy, with the Skrift user ID as its primary key."""

    __tablename__ = "account_policies"
    __table_args__ = (
        CheckConstraint("account_type IN ('member', 'admin')", name="account_policy_type"),
        CheckConstraint("promotion_revision >= 0", name="account_policy_revision"),
        CheckConstraint("turn_limit_bytes >= 0", name="turn_limit_nonnegative"),
        CheckConstraint("tunnel_limit >= 0", name="tunnel_limit_nonnegative"),
    )

    id: Mapped[UUID] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), primary_key=True)
    account_type: Mapped[str] = mapped_column(String(6), default="member", server_default="member")
    plan_id: Mapped[str | None] = mapped_column(String(64))
    turn_limit_bytes: Mapped[int | None] = mapped_column(BigInteger)
    tunnel_limit: Mapped[int | None] = mapped_column(Integer)
    tunnel_access: Mapped[bool] = mapped_column(
        Boolean(create_constraint=True, name="account_policy_tunnel_access"),
        default=False, server_default=false(),
    )
    promotion_revision: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    build_webrtc: Mapped[bool] = mapped_column(Boolean, default=True, server_default=true())
    build_tunnel: Mapped[bool | None] = mapped_column(Boolean)
    webrtc_revision: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    tunnel_revision: Mapped[int] = mapped_column(Integer, default=0, server_default="0")


class AccountPolicyAudit(Base):
    """Each committed operator change, retained after deletion of the account."""

    __tablename__ = "account_policy_audit"

    target_user_id: Mapped[UUID] = mapped_column(GUID(length=16), index=True)
    actor: Mapped[str] = mapped_column(String(512))
    old_policy: Mapped[dict] = mapped_column(JSON)
    new_policy: Mapped[dict] = mapped_column(JSON)


class UserEmailPreference(Base):
    """Build's one-to-one extension of a Skrift user: explicit product-mail consent.

    Missing rows mean no consent, including all accounts that predate this feature.
    Transactional waitlist and invite messages do not read this preference.
    """

    __tablename__ = "user_email_preferences"

    user_id: Mapped[UUID] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), unique=True, nullable=False
    )
    product_email_opt_in: Mapped[bool] = mapped_column(
        Boolean, default=False, server_default=false(), nullable=False
    )
    product_email_opted_in_at: Mapped[datetime | None] = mapped_column(
        DateTimeUTC(timezone=True), nullable=True
    )


class TransportSession(Base):
    """One client session's transport life, as the bridge reported it
    (``planning/v2/Transport Telemetry Spec.md`` §Storage). Content-free: ids,
    timestamps, and three words for a path. The rules that fill these columns
    are ``transport_report.apply_event``; the admin transport page reads them.
    """

    __tablename__ = "transport_sessions"
    __table_args__ = (
        UniqueConstraint("device_id", "session_id", name="uq_transport_sessions_device_session"),
    )

    session_id: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    # Plain columns, not FKs: a device or user deleted later must not take the
    # count with it — the row is history, and the owner is copied at mint.
    device_id: Mapped[UUID] = mapped_column(GUID(length=16), nullable=False, index=True)
    owner_user_id: Mapped[UUID | None] = mapped_column(GUID(length=16), nullable=True, index=True)

    minted_at: Mapped[datetime | None] = mapped_column(DateTimeUTC(timezone=True), nullable=True, index=True)
    first_carrying_at: Mapped[datetime | None] = mapped_column(DateTimeUTC(timezone=True), nullable=True)
    # "direct" | "turn"; null until the first carrying.
    first_path: Mapped[str | None] = mapped_column(String(16), nullable=True)
    # "relay" | "direct" | "turn"
    current_path: Mapped[str] = mapped_column(String(16), default="relay", nullable=False)
    carrying_count: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    turn_count: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    # How often the session lost its last DataChannel while still alive — the
    # bridge's ``channels_lost``. The column keeps its original name (it was
    # ``fell_back`` while the relay was still a data plane) so no migration is
    # needed; both words count here.
    fell_back_count: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    ended_at: Mapped[datetime | None] = mapped_column(DateTimeUTC(timezone=True), nullable=True)

# Register HTTP authority tables with the same Alembic metadata loader.
from buildapp.bridge_http_models import (  # noqa: E402,F401
    BridgeHttpClient, BridgeHttpChallenge, BridgeHttpEndpoint, BridgeHttpFamily, BridgeHttpReplay, BridgeHttpToken,
)


# A single opaque document per account. No plaintext indexing or project references.

space_settings = Table(
    "space_settings", Base.metadata,
    Column("owner_id", GUID(length=16), ForeignKey("users.id", ondelete="CASCADE"), primary_key=True),
    Column("revision", BigInteger, nullable=False),
    Column("ciphertext", Text, nullable=False),
    CheckConstraint("revision > 0", name="space_revision"),
    CheckConstraint("length(ciphertext) BETWEEN 40 AND 1048576", name="space_size"),
)
