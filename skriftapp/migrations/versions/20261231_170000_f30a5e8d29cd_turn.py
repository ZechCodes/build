"""Private TURN mapping and monthly usage in replaceable UTC buckets."""

import sqlalchemy as sa
from advanced_alchemy.types import DateTimeUTC, GUID
from alembic import op

revision = "f30a5e8d29cd"
down_revision = "94d88ea37c12"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "turn_tags",
        sa.Column("environment", sa.String(8), nullable=False),
        sa.Column("user_id", GUID(length=16), nullable=False),
        sa.Column("tag", sa.String(32), nullable=False),
        sa.PrimaryKeyConstraint("environment", "user_id", name=op.f("pk_turn_tags")),
        sa.ForeignKeyConstraint(["user_id"], ["users.id"], ondelete="CASCADE",
                                name=op.f("fk_turn_tags_user_id_users")),
        sa.UniqueConstraint("tag", name=op.f("uq_turn_tags_tag")),
    )
    op.create_table(
        "turn_buckets",
        sa.Column("environment", sa.String(8), nullable=False),
        sa.Column("bucket", DateTimeUTC(timezone=True), nullable=False),
        sa.Column("key_id", sa.String(64), nullable=False),
        sa.Column("tag", sa.String(32), nullable=False),
        sa.Column("egress_bytes", sa.BigInteger(), nullable=False),
        sa.Column("polled_at", DateTimeUTC(timezone=True), nullable=False),
        sa.Column("delay_seconds", sa.Integer(), nullable=True),
        sa.PrimaryKeyConstraint("environment", "bucket", "key_id", "tag", name=op.f("pk_turn_buckets")),
    )


def downgrade():
    op.drop_table("turn_buckets")
    op.drop_table("turn_tags")
