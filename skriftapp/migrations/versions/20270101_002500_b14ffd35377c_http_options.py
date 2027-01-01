"""Add named HTTPS listeners without changing the legacy slot cardinality."""

import sqlalchemy as sa
from advanced_alchemy.types import DateTimeUTC, GUID
from alembic import op

revision = "b14ffd35377c"
down_revision = "73de819a9c24"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("bridge_http_endpoints", sa.Column("direct_binding", sa.String(64)))
    op.add_column("bridge_http_families", sa.Column("option_id", sa.String(36)))
    op.add_column("bridge_http_challenges", sa.Column("option_id", sa.String(36)))
    op.add_column("bridge_http_challenges", sa.Column("endpoint_epoch", sa.String(128)))
    op.add_column("bridge_http_challenges", sa.Column("pairing_generation", sa.String(64)))
    op.create_table(
        "bridge_http_options",
        sa.Column("id", GUID(length=16), primary_key=True),
        sa.Column("device_id", GUID(length=16), sa.ForeignKey("devices.id", ondelete="CASCADE"), nullable=False),
        sa.Column("user_id", GUID(length=16), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
        sa.Column("option_id", sa.String(36), nullable=False),
        sa.Column("origin", sa.String(2048), nullable=False),
        sa.Column("identity_fingerprint", sa.String(64), nullable=False),
        sa.Column("endpoint_epoch", sa.String(128), nullable=False),
        sa.Column("authorization_epoch", sa.Integer(), nullable=False),
        sa.Column("enabled", sa.Boolean(), nullable=False),
        sa.Column("direct_binding", sa.String(64)),
        sa.Column("sa_orm_sentinel", sa.Integer()),
        sa.Column("created_at", DateTimeUTC(timezone=True), nullable=False),
        sa.Column("updated_at", DateTimeUTC(timezone=True), nullable=False),
        sa.UniqueConstraint("device_id", "option_id", name="uq_bridge_http_option_pairing"),
    )
    op.create_index("ix_bridge_http_options_user_id", "bridge_http_options", ["user_id"])
    op.create_index(
        "uq_bridge_http_active_origin", "bridge_http_options", ["device_id", "origin"],
        unique=True, postgresql_where=sa.text("enabled IS TRUE"), sqlite_where=sa.text("enabled IS TRUE"),
    )


def downgrade():
    # Never reinterpret a named grant or challenge as legacy after rollback.
    op.execute("DELETE FROM bridge_http_families WHERE option_id IS NOT NULL")
    op.execute("DELETE FROM bridge_http_challenges WHERE option_id IS NOT NULL")
    op.drop_table("bridge_http_options")
    op.drop_column("bridge_http_challenges", "pairing_generation")
    op.drop_column("bridge_http_challenges", "endpoint_epoch")
    op.drop_column("bridge_http_challenges", "option_id")
    op.drop_column("bridge_http_families", "option_id")
    op.drop_column("bridge_http_endpoints", "direct_binding")
