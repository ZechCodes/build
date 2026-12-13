"""Webhook recipient keys and device lifecycle operation outcomes."""

import sqlalchemy as sa
from advanced_alchemy.types import DateTimeUTC, GUID
from alembic import op

revision = "7d41c0e9a2b3"
down_revision = "2fbaeac10b0e"
branch_labels = None
depends_on = None


def _moment(name, nullable=True):
    return sa.Column(name, DateTimeUTC(timezone=True), nullable=nullable)


def _pairing_columns():
    return [
        sa.Column("id", GUID(length=16), nullable=False),
        sa.Column("device_id", GUID(length=16), nullable=False),
        sa.Column("device_epoch", sa.Integer(), nullable=False),
        _moment("pairing_created_at", nullable=False),
    ]


def upgrade():
    _create_recipient_keys()
    _create_operations()


def _create_recipient_keys():
    op.create_table(
        "hosted_webhook_recipient_keys",
        *_pairing_columns(),
        sa.Column("key_version", sa.BigInteger(), nullable=False),
        sa.Column("public_key", sa.String(43), nullable=False),
        sa.Column("created_at_ms", sa.BigInteger(), nullable=False),
        sa.Column("signature", sa.String(128), nullable=False),
        _moment("registered_at", nullable=False),
        _moment("retired_at"),
        sa.Column("retired_code", sa.String(16), nullable=True),
        sa.CheckConstraint("key_version >= 1", name=op.f("ck_hosted_webhook_recipient_keys_key_version_positive")),
        sa.CheckConstraint(
            "(retired_at IS NULL AND retired_code IS NULL) OR "
            "(retired_at IS NOT NULL AND retired_code IN ('superseded', 'withdrawn'))",
            name=op.f("ck_hosted_webhook_recipient_keys_retirement"),
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_hosted_webhook_recipient_keys")),
        sa.UniqueConstraint(
            "device_id", "device_epoch", "pairing_created_at", "key_version",
            name="uq_hosted_webhook_recipient_keys_version",
        ),
    )
    op.create_index(
        op.f("ix_hosted_webhook_recipient_keys_device_id"), "hosted_webhook_recipient_keys", ["device_id"],
    )


def _create_operations():
    op.create_table(
        "hosted_webhook_operations",
        *_pairing_columns(),
        sa.Column("operation_id", sa.String(128), nullable=False),
        sa.Column("kind", sa.String(16), nullable=False),
        sa.Column("hook_id", GUID(length=16), nullable=False),
        sa.Column("request", sa.String(64), nullable=False),
        sa.Column("result", sa.JSON(), nullable=False),
        _moment("created_at", nullable=False),
        sa.CheckConstraint("kind IN ('rotate', 'delete')", name=op.f("ck_hosted_webhook_operations_kind")),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_hosted_webhook_operations")),
        sa.UniqueConstraint(
            "device_id", "device_epoch", "pairing_created_at", "operation_id",
            name="uq_hosted_webhook_operations_operation",
        ),
    )
    op.create_index(op.f("ix_hosted_webhook_operations_device_id"), "hosted_webhook_operations", ["device_id"])
    op.create_index(op.f("ix_hosted_webhook_operations_created_at"), "hosted_webhook_operations", ["created_at"])


def downgrade():
    op.drop_table("hosted_webhook_operations")
    op.drop_table("hosted_webhook_recipient_keys")
