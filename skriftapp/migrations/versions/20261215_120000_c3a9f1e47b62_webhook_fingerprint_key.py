"""The hosted app's own webhook fingerprint key: its marker and its wraps."""

import sqlalchemy as sa
from advanced_alchemy.types import DateTimeUTC, GUID
from alembic import op

revision = "c3a9f1e47b62"
down_revision = "7d41c0e9a2b3"
branch_labels = None
depends_on = None


def _moment(name):
    return sa.Column(name, DateTimeUTC(timezone=True), nullable=False)


def upgrade():
    op.create_table(
        "hosted_webhook_key_marker",
        sa.Column("id", sa.SmallInteger(), autoincrement=False, nullable=False),
        sa.Column("key_id", GUID(length=16), nullable=False),
        sa.Column("source", sa.String(16), nullable=False),
        _moment("initialised_at"),
        sa.CheckConstraint("id = 1", name=op.f("ck_hosted_webhook_key_marker_singleton")),
        sa.CheckConstraint(
            "source IN ('generated', 'adopted')", name=op.f("ck_hosted_webhook_key_marker_known_source"),
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_hosted_webhook_key_marker")),
    )
    op.create_table(
        "hosted_webhook_key_wraps",
        sa.Column("version", sa.Integer(), autoincrement=False, nullable=False),
        sa.Column("root_id", sa.LargeBinary(), nullable=False),
        sa.Column("nonce", sa.LargeBinary(), nullable=False),
        sa.Column("ciphertext", sa.LargeBinary(), nullable=False),
        _moment("created_at"),
        sa.CheckConstraint("version >= 1", name=op.f("ck_hosted_webhook_key_wraps_version_positive")),
        sa.PrimaryKeyConstraint("version", name=op.f("pk_hosted_webhook_key_wraps")),
        sa.UniqueConstraint("root_id", name="uq_hosted_webhook_key_wraps_root"),
        sa.UniqueConstraint("nonce", name="uq_hosted_webhook_key_wraps_nonce"),
    )


def downgrade():
    op.drop_table("hosted_webhook_key_wraps")
    op.drop_table("hosted_webhook_key_marker")
