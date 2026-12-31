"""Private issuer mapping and replaceable five-minute TURN egress estimates."""

from datetime import datetime
from uuid import UUID

from advanced_alchemy.types import DateTimeUTC, GUID
from skrift.db.base import Base
from sqlalchemy import BigInteger, ForeignKey, Integer, String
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
