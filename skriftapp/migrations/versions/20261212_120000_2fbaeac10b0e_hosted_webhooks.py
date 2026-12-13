"""Hosted webhook hooks, their Build credentials and the sealed calls queued for them."""

import sqlalchemy as sa
from advanced_alchemy.types import DateTimeUTC, GUID
from alembic import op

revision = "2fbaeac10b0e"
down_revision = "4ac3e7d238b1"
branch_labels = None
depends_on = None

DELIVERY_STATUSES = "('pending', 'stored', 'expired', 'cancelled', 'delivered', 'script_failed', 'refused')"


def _moment(name, nullable=True):
    return sa.Column(name, DateTimeUTC(timezone=True), nullable=nullable)


def upgrade():
    _create_hooks()
    _create_credentials()
    _create_deliveries()


def _create_hooks():
    op.create_table(
        "hosted_webhook_hooks",
        sa.Column("id", GUID(length=16), nullable=False),
        sa.Column("owner_user_id", GUID(length=16), nullable=False),
        sa.Column("device_id", GUID(length=16), nullable=False),
        sa.Column("device_epoch", sa.Integer(), nullable=False),
        _moment("pairing_created_at", nullable=False),
        sa.Column("registration_key", sa.String(128), nullable=False),
        sa.Column("label", sa.String(128), nullable=False),
        sa.Column("project_id", sa.String(128), nullable=False),
        sa.Column("target_agent_id", sa.String(128), nullable=False),
        sa.Column("handler_revision", sa.String(128), nullable=False),
        _moment("created_at", nullable=False),
        _moment("deleted_at"),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_hosted_webhook_hooks")),
    )
    op.create_index(op.f("ix_hosted_webhook_hooks_device_id"), "hosted_webhook_hooks", ["device_id"])
    op.create_index(
        "uq_hosted_webhook_hooks_registration", "hosted_webhook_hooks",
        ["device_id", "device_epoch", "pairing_created_at", "registration_key"], unique=True,
        postgresql_where=sa.text("deleted_at IS NULL"), sqlite_where=sa.text("deleted_at IS NULL"),
    )


def _create_credentials():
    op.create_table(
        "hosted_webhook_credentials",
        sa.Column("id", GUID(length=16), nullable=False),
        sa.Column("hook_id", GUID(length=16), nullable=False),
        sa.Column("version", sa.Integer(), nullable=False),
        sa.Column("secret_hash", sa.String(64), nullable=False),
        _moment("created_at", nullable=False),
        _moment("expires_at"),
        _moment("revoked_at"),
        sa.ForeignKeyConstraint(
            ["hook_id"], ["hosted_webhook_hooks.id"], ondelete="CASCADE",
            name=op.f("fk_hosted_webhook_credentials_hook_id_hosted_webhook_hooks"),
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_hosted_webhook_credentials")),
        sa.UniqueConstraint("hook_id", "version", name="uq_hosted_webhook_credentials_version"),
        sa.UniqueConstraint("secret_hash", name=op.f("uq_hosted_webhook_credentials_secret_hash")),
    )
    op.create_index(op.f("ix_hosted_webhook_credentials_hook_id"), "hosted_webhook_credentials", ["hook_id"])


def _create_deliveries():
    op.create_table(
        "hosted_webhook_deliveries",
        sa.Column("id", GUID(length=16), nullable=False),
        sa.Column("hook_id", GUID(length=16), nullable=False),
        sa.Column("device_id", GUID(length=16), nullable=False),
        sa.Column("device_epoch", sa.Integer(), nullable=False),
        _moment("pairing_created_at", nullable=False),
        sa.Column("handler_revision", sa.String(128), nullable=False),
        sa.Column("sender_key_mac", sa.LargeBinary(32), nullable=True),
        sa.Column("content_mac", sa.LargeBinary(32), nullable=False),
        sa.Column("envelope", sa.LargeBinary(), nullable=True),
        sa.Column("key_version", sa.Integer(), nullable=False),
        sa.Column("body_bytes", sa.Integer(), nullable=False),
        _moment("received_at", nullable=False),
        _moment("expires_at", nullable=False),
        sa.Column("status", sa.String(16), nullable=False),
        _moment("stored_at"),
        _moment("closed_at"),
        sa.Column("closed_code", sa.String(32), nullable=True),
        sa.Column("failure_code", sa.String(32), nullable=True),
        _moment("settled_at"),
        sa.ForeignKeyConstraint(
            ["hook_id"], ["hosted_webhook_hooks.id"], ondelete="CASCADE",
            name=op.f("fk_hosted_webhook_deliveries_hook_id_hosted_webhook_hooks"),
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_hosted_webhook_deliveries")),
        sa.UniqueConstraint("hook_id", "sender_key_mac", name="uq_hosted_webhook_deliveries_sender_key"),
        *_delivery_checks(),
    )
    op.create_index(
        "ix_hosted_webhook_deliveries_recovery", "hosted_webhook_deliveries",
        ["device_id", "status", "received_at", "id"],
    )
    op.create_index(
        "ix_hosted_webhook_deliveries_hook_status", "hosted_webhook_deliveries",
        ["hook_id", "status", "received_at"],
    )


def _delivery_checks():
    rules = {
        "known_status": f"status IN {DELIVERY_STATUSES}",
        "settled_has_time": "(status IN ('delivered', 'script_failed', 'refused')) = (settled_at IS NOT NULL)",
        "open_is_unclosed": "status NOT IN ('pending', 'stored') OR closed_at IS NULL",
        "closed_has_time": "status NOT IN ('expired', 'cancelled') OR closed_at IS NOT NULL",
        "only_pending_is_sealed": "(status = 'pending') = (envelope IS NOT NULL)",
        "stored_has_time": "status != 'stored' OR stored_at IS NOT NULL",
    }
    return [
        sa.CheckConstraint(rule, name=op.f(f"ck_hosted_webhook_deliveries_{name}"))
        for name, rule in rules.items()
    ]


def downgrade():
    op.drop_table("hosted_webhook_deliveries")
    op.drop_table("hosted_webhook_credentials")
    op.drop_table("hosted_webhook_hooks")
