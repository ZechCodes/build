"""Opaque WebRTC sign-ins survive TURN renewal and changes of route."""

import sqlalchemy as sa
from advanced_alchemy.types import DateTimeUTC, GUID
from alembic import op

revision = "73de819a9c24"
down_revision = "5bcafd8173eb"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "rtc_sessions",
        sa.Column("id", GUID(length=16), primary_key=True),
        sa.Column("environment", sa.String(8), nullable=False),
        sa.Column("user_id", GUID(length=16), nullable=False),
        sa.Column("device_id", GUID(length=16), nullable=False),
        sa.Column("pairing_created_at", DateTimeUTC(timezone=True), nullable=False),
        sa.Column("device_epoch", sa.Integer(), nullable=False),
        sa.Column("binding_hash", sa.String(64), nullable=False),
        sa.Column("desktop_jti", sa.String(64)),
        sa.Column("family_id", sa.String(32)),
        sa.UniqueConstraint("user_id", "environment", "device_id", "pairing_created_at",
                            "device_epoch", "binding_hash", name="uq_rtc_session_pairing"),
    )


def downgrade():
    op.drop_table("rtc_sessions")
