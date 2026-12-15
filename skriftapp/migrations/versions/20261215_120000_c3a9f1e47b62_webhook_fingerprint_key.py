"""The hosted app's own webhook fingerprint key: its marker and its wraps.

The downgrade drops the key with its tables. It refuses while the queue still holds
calls, whose fingerprints only that key can match; once the queue holds none, the
key is dropped and the next first use makes another.
"""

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


KEY_ROWS = sa.text(
    "SELECT EXISTS (SELECT 1 FROM hosted_webhook_key_marker) OR EXISTS (SELECT 1 FROM hosted_webhook_key_wraps)"
)
HELD_CALLS = sa.text("SELECT EXISTS (SELECT 1 FROM hosted_webhook_deliveries)")
KEY_IN_USE = (
    "refusing to drop the webhook fingerprint key: the queue still holds calls fingerprinted under it, "
    "and without it their retries would be delivered again. Downgrade once hosted_webhook_deliveries "
    "is empty; calls are purged 30 days after they close"
)


def _queue_holds_calls_under_a_stored_key(bind) -> bool:
    if not sa.inspect(bind).has_table("hosted_webhook_deliveries"):
        return False
    return bool(bind.scalar(KEY_ROWS)) and bool(bind.scalar(HELD_CALLS))


def downgrade():
    if _queue_holds_calls_under_a_stored_key(op.get_bind()):
        raise RuntimeError(KEY_IN_USE)
    op.drop_table("hosted_webhook_key_wraps")
    op.drop_table("hosted_webhook_key_marker")
