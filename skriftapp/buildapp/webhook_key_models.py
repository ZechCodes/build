"""Hosted rows for the queue's fingerprint key, which the app makes and keeps itself.

Two tables on purpose. The marker says a key was initialised for this queue and
names it; the wraps hold that one key encrypted under an app secret, at most two
of them while the app secret rotates. A marker without a wrap that opens is a
lost key, never a reason to make another (``webhook_fingerprint_key``).
No row holds the key or an app secret in the clear."""

from datetime import datetime
from uuid import UUID

from advanced_alchemy.types import DateTimeUTC, GUID
from skrift.db.base import Base
from sqlalchemy import CheckConstraint, Integer, LargeBinary, SmallInteger, String, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

MARKER_ID = 1
KEY_SOURCES = ("generated", "adopted")


@Base.registry.mapped
class HostedWebhookKeyMarker:
    """The one row that says this queue's fingerprint key exists. ``key_id`` names
    the key without revealing it and is authenticated by every wrap of it."""

    __tablename__ = "hosted_webhook_key_marker"
    __table_args__ = (
        CheckConstraint(f"id = {MARKER_ID}", name="singleton"),
        CheckConstraint(f"source IN {KEY_SOURCES!r}", name="known_source"),
    )

    id: Mapped[int] = mapped_column(SmallInteger, primary_key=True, autoincrement=False)
    key_id: Mapped[UUID] = mapped_column(GUID(length=16))
    source: Mapped[str] = mapped_column(String(16))
    initialised_at: Mapped[datetime] = mapped_column(DateTimeUTC(timezone=True))


@Base.registry.mapped
class HostedWebhookKeyWrap:
    """The key encrypted under one app secret. ``root_id`` names that secret without
    revealing it; ``version`` counts wraps of the same key and is authenticated."""

    __tablename__ = "hosted_webhook_key_wraps"
    __table_args__ = (
        CheckConstraint("version >= 1", name="version_positive"),
        UniqueConstraint("root_id", name="uq_hosted_webhook_key_wraps_root"),
        UniqueConstraint("nonce", name="uq_hosted_webhook_key_wraps_nonce"),
    )

    version: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=False)
    root_id: Mapped[bytes] = mapped_column(LargeBinary)
    nonce: Mapped[bytes] = mapped_column(LargeBinary)
    ciphertext: Mapped[bytes] = mapped_column(LargeBinary)
    created_at: Mapped[datetime] = mapped_column(DateTimeUTC(timezone=True))
