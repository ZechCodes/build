"""Short-lived TURN logins and their desktop session bindings."""

import sqlalchemy as sa
from advanced_alchemy.types import DateTimeUTC, GUID
from alembic import op

revision = "5bcafd8173eb"
down_revision = "f30a5e8d29cd"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "turn_logins",
        sa.Column("id", GUID(length=16), primary_key=True),
        sa.Column("environment", sa.String(8), nullable=False),
        sa.Column("key_id", sa.String(64), nullable=False),
        sa.Column("user_id", GUID(length=16), nullable=False, index=True),
        sa.Column("device_id", GUID(length=16)),
        sa.Column("pairing_created_at", DateTimeUTC(timezone=True)),
        sa.Column("device_epoch", sa.Integer()),
        sa.Column("binding_hash", sa.String(64), nullable=False),
        sa.Column("desktop_jti", sa.String(64)),
        sa.Column("family_id", sa.String(32)),
        sa.Column("username", sa.String(126)),
        sa.Column("issued_at", DateTimeUTC(timezone=True), nullable=False),
        sa.Column("expires_at", DateTimeUTC(timezone=True), nullable=False, index=True),
        sa.Column("retry_at", DateTimeUTC(timezone=True), index=True),
        sa.Column("revoked_at", DateTimeUTC(timezone=True)),
    )
    op.create_table(
        "turn_desktop_sessions",
        sa.Column("binding_hash", sa.String(64), primary_key=True),
        sa.Column("user_id", GUID(length=16), nullable=False),
        sa.Column("family_id", sa.String(32), nullable=False, index=True),
        sa.Column("expires_at", DateTimeUTC(timezone=True), nullable=False, index=True),
    )


def downgrade():
    op.drop_table("turn_desktop_sessions")
    op.drop_table("turn_logins")
